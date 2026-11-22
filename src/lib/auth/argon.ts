import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';

/**
 * Argon2id parameters. Tuned for a baseline that completes in ~150ms on a
 * modern server CPU. Production deployments can tune via env later.
 *
 * memoryCost is in KiB. 64MB is OWASP's current minimum recommendation for
 * interactive logins.
 */
const OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
};

/**
 * At most this many hashes and verifies run at once in the process
 * (ARGON2_CONCURRENCY, read like TRUSTED_PROXY_HOPS: this module runs before
 * the env loader in some paths); the rest wait their turn, first come first
 * served. Each holds 64 MiB and a libuv thread for ~150 ms, and the per-IP
 * limits that throttle login, registration and reset bound one requester,
 * not a crowd of addresses: without a ceiling, requests from enough sources
 * at once held memory without bound and took every libuv thread (4 by
 * default) from file reads and DNS. Waiting is never refused, so a correct
 * password is never answered as a wrong one (a login has already reserved
 * its lockout attempt by then); a crowd makes logins slower, not fail.
 */
export const DEFAULT_ARGON2_CONCURRENCY = 2;

function argon2Concurrency(): number {
  const raw = Number(process.env.ARGON2_CONCURRENCY?.trim() || DEFAULT_ARGON2_CONCURRENCY);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_ARGON2_CONCURRENCY;
}

// Shared through globalThis: Next can hold several instances of this module, and the ceiling is process-wide.
const SLOTS = Symbol.for('docuridge.argon2.slots');
const slots: { running: number; waiting: Array<() => void> } = ((globalThis as Record<symbol, unknown>)[SLOTS] ??= {
  running: 0,
  waiting: [],
}) as { running: number; waiting: Array<() => void> };

async function withArgon2Slot<T>(work: () => Promise<T>): Promise<T> {
  if (slots.running >= argon2Concurrency()) {
    await new Promise<void>((resolve) => slots.waiting.push(resolve));
  } else {
    slots.running++;
  }
  try {
    return await work();
  } finally {
    // Handed straight to the next in line, or given back.
    const next = slots.waiting.shift();
    if (next) next();
    else slots.running--;
  }
}

/** Hashes and verifies running and waiting right now (tests and diagnostics). */
export function argon2InFlight(): { running: number; waiting: number } {
  return { running: slots.running, waiting: slots.waiting.length };
}

export async function hashPassword(plain: string): Promise<string> {
  return withArgon2Slot(() => argon2.hash(plain, OPTIONS));
}

/**
 * Verify a password. Returns false on any error (malformed hash, mismatch);
 * never throws. Constant-time within argon2.
 */
export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await withArgon2Slot(() => argon2.verify(hash, plain, OPTIONS));
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | null = null;

/**
 * Spend the same Argon2 work as a real verify when there is no hash to check
 * (unknown, deleted, locked or password-less account), so response time does
 * not reveal whether the account exists. Always false.
 */
export async function verifyDummyPassword(plain: string): Promise<false> {
  dummyHash ??= hashPassword(randomBytes(32).toString('base64'));
  await verifyPassword(await dummyHash, plain);
  return false;
}
