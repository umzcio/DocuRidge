import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const config = require('../../next.config.js') as {
  experimental: { middlewareClientMaxBodySize?: string; serverActions: { bodySizeLimit: string } };
};

const bytes = (size: string): number => {
  const m = /^(\d+)mb$/.exec(size);
  if (!m) throw new Error(`unexpected size ${size}`);
  return Number(m[1]) * 1024 * 1024;
};

describe('request body limits in next.config.js', () => {
  it('lets the middleware pass as much of a body as a server action may take', () => {
    // Next cuts a body that passes middleware at `middlewareClientMaxBodySize`
    // (10 MB unless set), so an upload over that never reached its action whole.
    const { middlewareClientMaxBodySize, serverActions } = config.experimental;
    expect(middlewareClientMaxBodySize).toBeDefined();
    expect(bytes(middlewareClientMaxBodySize!)).toBeGreaterThanOrEqual(bytes(serverActions.bodySizeLimit));
  });

  it('takes a body at least as large as the default upload limit', () => {
    // MAX_UPLOAD_BYTES defaults to 25 MB (src/lib/env.ts, .env.example).
    expect(bytes(config.experimental.serverActions.bodySizeLimit)).toBeGreaterThanOrEqual(26_214_400);
  });
});
