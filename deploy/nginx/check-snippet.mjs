#!/usr/bin/env node
/**
 * Runs deploy/nginx/docuridge.conf for real and requests every location.
 *
 * `nginx -t` accepts a location whose `proxy_pass` variable is empty at
 * request time; only a request shows the 500. So this takes the snippet as
 * it is written (the commented lines under its two "Add inside" headings),
 * changes nothing in it but the upstream's address, serves it from a
 * private nginx on 127.0.0.1 (a free high port; never another address), and
 * checks that:
 *
 *   - every location reaches the upstream, for GET and for POST;
 *   - a body just under each location's limit is passed on, and one just
 *     over is refused with 413 by nginx (the upstream never sees it);
 *   - a signing page's 25 document requests at once are all served.
 *
 * Usage: node deploy/nginx/check-snippet.mjs [path to another copy of the snippet]
 * Exits 0 when every check passes, and also (saying so) when nginx is not
 * installed; 1 on a failed check. Both servers are stopped before it exits.
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MiB = 1024 * 1024;

if (spawnSync('nginx', ['-v']).error) {
  console.log('check-snippet: nginx is not installed here; skipped.');
  process.exit(0);
}

/** The configuration lines under a heading of the snippet, uncommented. */
function section(text, heading, until) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.includes(heading));
  if (start < 0) throw new Error(`the snippet has no "${heading}" heading`);
  const end = until ? lines.findIndex((line, i) => i > start && line.includes(until)) : lines.length;
  return lines
    .slice(start + 1, end < 0 ? lines.length : end)
    .map((line) => (line.startsWith('# ') ? line.slice(2) : line === '#' ? '' : line))
    .join('\n');
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const snippet = readFileSync(process.argv[2] ?? path.join(here, 'docuridge.conf'), 'utf8');
const httpPart = section(snippet, 'Add inside `http {', 'Add inside `server {');
const serverPart = section(snippet, 'Add inside `server {');

// The upstream: answers every request with what it saw, having read the body.
const seen = [];
const upstream = http.createServer((req, res) => {
  let bytes = 0;
  req.on('data', (chunk) => (bytes += chunk.length));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, bytes, prefix: req.headers['x-forwarded-prefix'] });
    res.writeHead(200, { 'x-upstream': 'reached', 'content-type': 'text/plain' });
    res.end(`${req.method} ${req.url} ${bytes}`);
  });
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;
const port = await freePort();

const dir = mkdtempSync(path.join(os.tmpdir(), 'docuridge-nginx-check-'));
for (const sub of ['logs', 'body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']) mkdirSync(path.join(dir, sub));
const conf = `
${process.getuid?.() === 0 ? 'user root;' : ''}
worker_processes 1;
pid ${dir}/nginx.pid;
error_log ${dir}/logs/error.log warn;
events { worker_connections 256; }
http {
    access_log off;
    client_body_temp_path ${dir}/body;
    proxy_temp_path ${dir}/proxy;
    fastcgi_temp_path ${dir}/fastcgi;
    uwsgi_temp_path ${dir}/uwsgi;
    scgi_temp_path ${dir}/scgi;
${httpPart.replaceAll('docuridge_app:3000', `127.0.0.1:${upstreamPort}`)}
    server {
        listen 127.0.0.1:${port};
        server_name localhost;
${serverPart.replaceAll('docuridge_app:3000', `127.0.0.1:${upstreamPort}`)}
        location / { return 404; }
    }
}
`;
const confPath = path.join(dir, 'nginx.conf');
writeFileSync(confPath, conf);

const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

function request(method, url, bodyBytes = 0) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, headers: bodyBytes ? { 'content-length': bodyBytes, 'content-type': 'application/octet-stream' } : {} },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, reached: res.headers['x-upstream'] === 'reached', text }));
      },
    );
    // nginx closes the connection on a body over its limit while it is still being sent.
    req.on('error', () => resolve({ status: 0, reached: false, text: 'connection closed' }));
    if (bodyBytes) {
      const chunk = Buffer.alloc(Math.min(bodyBytes, MiB), 0x61);
      for (let sent = 0; sent < bodyBytes; sent += chunk.length) req.write(chunk.subarray(0, Math.min(chunk.length, bodyBytes - sent)));
    }
    req.end();
  });
}

let nginx;
try {
  const test = spawnSync('nginx', ['-t', '-c', confPath, '-p', dir], { encoding: 'utf8' });
  check(test.status === 0, `nginx -t accepts the snippet${test.status === 0 ? '' : `: ${test.stderr}`}`);
  if (test.status !== 0) throw new Error('nginx -t failed');

  nginx = spawn('nginx', ['-c', confPath, '-p', dir, '-g', 'daemon off;'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    const up = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => (socket.destroy(), resolve(true)));
      socket.on('error', () => resolve(false));
    });
    if (up) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // Every location reaches the upstream, with the forwarding headers of the main block.
  const locations = [
    ['GET', '/DocuRidge'],
    ['GET', '/DocuRidge/'],
    ['GET', '/DocuRidge/dashboard'],
    ['GET', '/DocuRidge/dashboard/envelopes/new'],
    ['POST', '/DocuRidge/dashboard/envelopes/new'],
    ['GET', '/DocuRidge/sign/abc'],
    ['POST', '/DocuRidge/sign/abc'],
    ['GET', '/DocuRidge/sign/abc/document?item=1'],
    ['GET', '/DocuRidge/dashboard/bulk-send'],
    ['POST', '/DocuRidge/dashboard/bulk-send'],
    ['POST', '/DocuRidge/api/ai/field-suggestions'],
    ['POST', '/DocuRidge/login'],
    ['GET', '/DocuRidge/api/v1/envelopes'],
  ];
  for (const [method, url] of locations) {
    seen.length = 0;
    const res = await request(method, url, method === 'POST' ? 100 : 0);
    const at = seen[0];
    check(
      res.status === 200 && res.reached && at?.url === url && at?.prefix === '/DocuRidge',
      `${method} ${url} reaches the upstream (${res.status}${res.reached ? '' : ', not from the upstream'})`,
    );
  }

  // Each location's body limit: just under is passed on whole, just over is refused by nginx.
  const limits = [
    ['/DocuRidge/dashboard/envelopes/new', 50],
    ['/DocuRidge/sign/abc', 36],
    ['/DocuRidge/dashboard/bulk-send', 2],
    ['/DocuRidge/api/ai/field-suggestions', 7],
    ['/DocuRidge/dashboard/settings', 1],
    ['/DocuRidge/api/v1/envelopes', 1],
    ['/DocuRidge', 1],
  ];
  for (const [url, mib] of limits) {
    seen.length = 0;
    const under = await request('POST', url, mib * MiB - 1024);
    check(under.status === 200 && seen[0]?.bytes === mib * MiB - 1024, `POST ${url} of just under ${mib} MiB is passed on (${under.status})`);
    seen.length = 0;
    const over = await request('POST', url, mib * MiB + 1024);
    check((over.status === 413 || over.status === 0) && seen.length === 0, `POST ${url} of just over ${mib} MiB is refused by nginx (${over.status || over.text})`);
    // Space the large uploads out: the snippet limits them per address per minute.
    await new Promise((resolve) => setTimeout(resolve, 1100));
  }

  // A signing page asks for every document of its envelope at once.
  const page = await Promise.all(Array.from({ length: 25 }, (_, i) => request('GET', `/DocuRidge/sign/abc/document?item=${i}`)));
  check(page.every((res) => res.status === 200 && res.reached), `25 document requests at once to the signing page are all served (${page.filter((r) => r.status !== 200).length} refused)`);
  // And three such pages from one address, with the page itself each time.
  const office = await Promise.all(Array.from({ length: 78 }, (_, i) => request('GET', `/DocuRidge/sign/t${i % 3}/document?item=${i}`)));
  check(office.every((res) => res.status === 200), `three signing pages loading from one address at once are all served (${office.filter((r) => r.status !== 200).length} refused)`);

  const errors = readFileSync(path.join(dir, 'logs', 'error.log'), 'utf8');
  check(!/uninitialized|invalid URL prefix/.test(errors), 'nginx logged no uninitialized variable or invalid upstream URL');
} catch (err) {
  failures.push(String(err));
  console.log(`FAIL ${err}`);
} finally {
  if (nginx) {
    nginx.kill('SIGQUIT');
    await new Promise((resolve) => nginx.once('exit', resolve));
  }
  await new Promise((resolve) => upstream.close(resolve));
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length === 0 ? '\ncheck-snippet: every check passed.' : `\ncheck-snippet: ${failures.length} check(s) failed.`);
process.exit(failures.length === 0 ? 0 : 1);
