import { describe, it, expect, beforeAll } from 'vitest';
import { mintSigningToken, verifySigningToken } from './token';

beforeAll(() => {
  // Provide all required env vars; the test only exercises token mint/verify.
  process.env.PUBLIC_URL = 'https://test.example/DocuRidge';
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';
  process.env.SESSION_SECRET = 'Jq3vX8mT1zK6pW0bL5cN9rF2hD7sG4yA';
  process.env.JWS_SIGNING_TOKEN_SECRET = 'uE4oR9aM2xV7kB1tZ6wC0nP5jH8dS3fQ';
  process.env.JWS_RESET_TOKEN_SECRET = 'gY7bN2sK5dW9fT1xM4rP8vL0cJ3hZ6qA';
  process.env.BOOTSTRAP_TOKEN = 'k3Zp8Qw1Xn6Tb4Vm';
  (process.env as Record<string, string>).NODE_ENV = 'test';
});

describe('signing tokens', () => {
  it('round-trip: mints a token and verifies it back to the same claims', async () => {
    const m = await mintSigningToken({ envelopeId: 'env_1', recipientId: 'rcp_1' });
    const claims = await verifySigningToken(m.token);
    expect(claims).not.toBeNull();
    expect(claims!.envelopeId).toBe('env_1');
    expect(claims!.recipientId).toBe('rcp_1');
    expect(claims!.jti).toBe(m.jti);
  });

  it('rejects a tampered token', async () => {
    const m = await mintSigningToken({ envelopeId: 'env_1', recipientId: 'rcp_1' });
    // Flip a character in the body.
    const parts = m.token.split('.');
    const flipped = `${parts[0]}.${parts[1]!.slice(0, -1)}A.${parts[2]}`;
    expect(await verifySigningToken(flipped)).toBeNull();
  });

  it('rejects an expired token', async () => {
    const m = await mintSigningToken({
      envelopeId: 'env_2',
      recipientId: 'rcp_2',
      ttlSeconds: -10,
    });
    expect(await verifySigningToken(m.token)).toBeNull();
  });

  it('different envelopes produce different jti', async () => {
    const a = await mintSigningToken({ envelopeId: 'env_a', recipientId: 'rcp_a' });
    const b = await mintSigningToken({ envelopeId: 'env_b', recipientId: 'rcp_b' });
    expect(a.jti).not.toBe(b.jti);
    expect(a.token).not.toBe(b.token);
  });

  it('rejects garbage', async () => {
    expect(await verifySigningToken('')).toBeNull();
    expect(await verifySigningToken('not.a.token')).toBeNull();
    expect(await verifySigningToken('aaaa.bbbb.cccc')).toBeNull();
  });
});
