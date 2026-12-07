import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  databasePasswordProblem,
  databasePasswordWeakness,
  databaseUrlPassword,
  databaseUrlProblem,
} from './database-password';
import { SHIPPED_DATABASE_PASSWORDS, SHIPPED_TEMPLATE_TEXT } from './secret-check';

/**
 * The database password: no template carries one, the stack refuses to run
 * without one or with one a template ever shipped, and Postgres has no host
 * port unless an operator adds docker-compose.db-port.yml.
 */

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const hex = () => randomBytes(32).toString('hex');

/** The lines of one top-level service of a compose file, up to the next one. */
function service(file: string, name: string): string {
  const text = read(file);
  const start = text.indexOf(`\n  ${name}:\n`);
  expect(start, `${file} has service ${name}`).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z_]+:\n|\n[a-z]/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

describe('the database password', () => {
  it('refuses none, and every password a template ever shipped, however it is cased or padded', () => {
    expect(databasePasswordProblem('')).toBe('is empty');
    for (const shipped of SHIPPED_DATABASE_PASSWORDS) {
      for (const variant of [shipped, shipped.toUpperCase(), ` ${shipped} `]) {
        expect(databasePasswordProblem(variant)).toBe('is example text shipped with DocuRidge, which is public');
      }
    }
    // Both stay on the secrets' list of shipped text too.
    expect(SHIPPED_TEMPLATE_TEXT).toEqual(expect.arrayContaining([...SHIPPED_DATABASE_PASSWORDS]));
  });

  it('accepts a generated one with no warning, and only warns about a poor one', () => {
    for (let i = 0; i < 50; i++) {
      const password = hex();
      expect(databasePasswordProblem(password)).toBeNull();
      expect(databasePasswordWeakness(password)).toBeNull();
    }
    for (const poor of ['Winter2026', 'docuridge-database-password', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']) {
      expect(databasePasswordProblem(poor)).toBeNull();
      expect(databasePasswordWeakness(poor)).toMatch(/openssl rand -hex 32/);
      expect(databasePasswordWeakness(poor)).not.toContain(poor);
    }
    // Compose puts it into DATABASE_URL as it is: "/" or "@" there breaks the URL.
    expect(databasePasswordWeakness(`${randomBytes(32).toString('base64')}/`)).toMatch(/characters a URL must escape/);
  });

  it('reads the password out of a postgres URL, and judges nothing it cannot read', () => {
    expect(databaseUrlPassword('postgresql://u:p%40ss@db:5432/d')).toBe('p@ss');
    expect(databaseUrlPassword('postgres://u:secret@db/d')).toBe('secret');
    expect(databaseUrlPassword('postgresql://u@db/d')).toBeNull();
    expect(databaseUrlPassword('not a url')).toBeNull();
    expect(databaseUrlPassword('mysql://u:change-me-in-real-deploy@db/d')).toBeNull();
    const shipped = SHIPPED_DATABASE_PASSWORDS[0]!;
    const problem = databaseUrlProblem(`postgresql://docuridge:${shipped}@docuridge_postgres:5432/docuridge?schema=public`);
    expect(problem).toMatch(/^its password is example text shipped with DocuRidge, which is public\. Set POSTGRES_PASSWORD/);
    expect(problem).not.toContain(shipped);
    // Percent-encoded, it is still the shipped password.
    expect(databaseUrlProblem(`postgresql://u:${encodeURIComponent(shipped).replace(/-/g, '%2D')}@db/d`)).not.toBeNull();
    expect(databaseUrlProblem(`postgresql://u:${hex()}@db/d`)).toBeNull();
  });
});

describe('getEnv and the database password', () => {
  afterEach(() => vi.unstubAllEnvs());

  async function load(databaseUrl: string) {
    vi.unstubAllEnvs();
    vi.stubEnv('PUBLIC_URL', 'https://docuridge.example.com/DocuRidge');
    vi.stubEnv('DATABASE_URL', databaseUrl);
    for (const name of ['SESSION_SECRET', 'JWS_SIGNING_TOKEN_SECRET', 'JWS_RESET_TOKEN_SECRET', 'BOOTSTRAP_TOKEN']) {
      vi.stubEnv(name, randomBytes(32).toString('base64url'));
    }
    vi.resetModules();
    return (await import('./env')).getEnv;
  }

  it('refuses a DATABASE_URL that carries a shipped password, naming the setting and not the value', async () => {
    for (const shipped of SHIPPED_DATABASE_PASSWORDS) {
      const getEnv = await load(`postgresql://docuridge:${shipped}@docuridge_postgres:5432/docuridge?schema=public`);
      let message = '';
      try {
        getEnv();
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/DATABASE_URL: its password is example text shipped with DocuRidge, which is public/);
      expect(message).not.toContain(shipped);
    }
  });

  it('loads with a generated password, a poor one, or none in the URL', async () => {
    for (const url of [`postgresql://docuridge:${hex()}@db:5432/docuridge`, 'postgresql://u:Winter2026@db/d', 'postgresql://u@db/d']) {
      expect((await load(url))().DATABASE_URL).toBe(url);
    }
  });
});

describe('what the repository ships', () => {
  const templates = readdirSync(ROOT).filter((name) => /^\.env(\..+)?\.example$/.test(name));

  it.each(templates)('%s carries no database password: POSTGRES_PASSWORD is there and empty, DATABASE_URL has none', (file) => {
    const active = read(file).split('\n').filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line));
    expect(active.filter((line) => line.startsWith('POSTGRES_PASSWORD='))).toEqual(['POSTGRES_PASSWORD=']);
    for (const line of active.filter((l) => l.startsWith('DATABASE_URL='))) {
      expect(databaseUrlPassword(line.slice('DATABASE_URL='.length))).toBeNull();
    }
  });

  it('docker-compose.yml requires POSTGRES_PASSWORD wherever it uses it', () => {
    const uses = read('docker-compose.yml').match(/\$\{POSTGRES_PASSWORD[^}]*\}/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(2);
    for (const use of uses) expect(use).toMatch(/^\$\{POSTGRES_PASSWORD:\?/);
  });

  it('the postgres service refuses exactly the shipped passwords before Postgres starts', () => {
    const postgres = service('docker-compose.yml', 'postgres');
    const guard = /case "\$\$POSTGRES_PASSWORD" in\n\s*([^)\n]+)\)\n[\s\S]*?exit 1[\s\S]*?esac\n\s*exec docker-entrypoint\.sh "\$\$@"/.exec(postgres);
    expect(guard, 'the guard in the postgres service').not.toBeNull();
    expect(guard![1]!.trim().split('|').sort()).toEqual([...SHIPPED_DATABASE_PASSWORDS].sort());
    // The image's entrypoint runs its default command.
    expect(postgres).toMatch(/\n {4}command: \["postgres"\]\n/);
  });

  it('gives Postgres no host port by default; the opt-in file publishes it on loopback only', () => {
    expect(service('docker-compose.yml', 'postgres')).not.toMatch(/\n {4}ports:/);
    const optIn = service('docker-compose.db-port.yml', 'postgres');
    const published = optIn.match(/^\s+- "([^"]+)"$/gm) ?? [];
    expect(published).toHaveLength(1);
    expect(published[0]!.trim()).toBe('- "127.0.0.1:${POSTGRES_HOST_PORT:-54317}:5432"');
  });
});
