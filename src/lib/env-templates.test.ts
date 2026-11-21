import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Lint for the env templates the repository ships (`.env.example`,
 * `.env.e2e.example`, and any added later).
 *
 * Docker Compose reads `NAME=      # note` as NAME = "# note": the value is
 * empty, so nothing marks where a comment could start, and the note becomes
 * the value. The four secrets were once written that way, which handed every
 * deployment that copied the template the same publicly known "secrets".
 * `docker run --env-file` and systemd's EnvironmentFile never strip a
 * same-line comment at all, so no assignment line may carry one, empty or not.
 */

const ROOT = path.resolve(__dirname, '../..');
const SECRET_NAMES = ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET', 'BOOTSTRAP_TOKEN'];

const templates = readdirSync(ROOT)
  .filter((name) => /^\.env(\..+)?\.example$/.test(name))
  .sort();

interface Assignment {
  line: number;
  name: string;
  value: string;
  /** False for a commented-out example (`# NAME=value`) an operator may uncomment. */
  active: boolean;
}

function assignments(file: string): Assignment[] {
  const out: Assignment[] = [];
  readFileSync(path.join(ROOT, file), 'utf8')
    .split('\n')
    .forEach((text, index) => {
      const m = /^(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(text);
      if (m) out.push({ line: index + 1, name: m[2]!, value: m[3]!, active: !m[1] });
    });
  return out;
}

describe('shipped env templates', () => {
  it('finds the templates', () => {
    expect(templates).toEqual(expect.arrayContaining(['.env.example', '.env.e2e.example']));
  });

  it.each(templates)('%s: no assignment line carries a same-line comment or trailing space', (file) => {
    const offending = assignments(file)
      .filter(({ value }) => /^\s*#/.test(value) || /\s#/.test(value) || /\s$/.test(value))
      .map(({ line, name }) => `${file}:${line} ${name}`);
    expect(offending).toEqual([]);
  });

  it.each(templates)('%s: the four secrets are present and left empty', (file) => {
    const active = assignments(file).filter((a) => a.active);
    for (const name of SECRET_NAMES) {
      expect(active.filter((a) => a.name === name).map((a) => a.value), `${file} ${name}`).toEqual(['']);
    }
  });
});

// `NAME=` is how a template leaves a setting to its default, and Compose
// passes it on as an empty string. A template that is copied unchanged, or
// with any commented-out example switched on, must still boot.
describe('shipped env templates load', () => {
  const secrets = Object.fromEntries(SECRET_NAMES.map((name) => [name, randomBytes(32).toString('base64url')]));
  const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/, '$2');

  async function load(env: Record<string, string>) {
    vi.unstubAllEnvs();
    // Compose supplies DATABASE_URL itself; the e2e template leaves it out.
    const full = { DATABASE_URL: 'postgresql://u:p@db.example.com:5432/d', ...env, ...secrets };
    for (const [name, value] of Object.entries(full)) vi.stubEnv(name, value);
    vi.resetModules();
    return (await import('./env')).getEnv();
  }
  afterEach(() => vi.unstubAllEnvs());

  it.each(templates)('%s: as shipped, and with each commented-out setting switched on', async (file) => {
    const all = assignments(file);
    const shipped = Object.fromEntries(all.filter((a) => a.active).map((a) => [a.name, unquote(a.value)]));
    await expect(load(shipped)).resolves.toBeTruthy();
    for (const example of all.filter((a) => !a.active)) {
      const switchedOn = { ...shipped, [example.name]: unquote(example.value) };
      await expect(load(switchedOn), `${file}:${example.line} ${example.name}`).resolves.toBeTruthy();
    }
  });
});
