import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BULK_SEND_MAX_RUNNING,
  BULK_SEND_MAX_WAITING,
  BULK_SEND_MAX_WAITING_PER_ORG,
  BULK_SEND_MAX_WAIT_MS,
  BULK_SEND_ORG_BUSY_MESSAGE,
  BULK_SEND_SERVER_BUSY_MESSAGE,
  BULK_SEND_USER_BUSY_MESSAGE,
  _resetBulkSendQueue,
  admitBulkSend,
  hasBulkSendEntry,
  isBulkSendLive,
  stopBulkSend,
  type BulkSendSignal,
} from './queue';

/** A queued job whose loop runs until the test ends it. */
interface Handle {
  jobId: string;
  placed: 'running' | 'waiting';
  started: boolean;
  expired: boolean;
  signal: BulkSendSignal | null;
  finish: () => void;
}

const order: string[] = [];
const errors: unknown[] = [];

function queue(user: string, org: string, maxRunMs = 60 * 60_000): Handle {
  const admission = admitBulkSend({ userId: user, orgId: org });
  if (!admission.ok) throw new Error(admission.error);
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const handle: Handle = { jobId: `job:${user}`, placed: 'waiting', started: false, expired: false, signal: null, finish };
  handle.placed = admission.ticket.start(handle.jobId, {
    run: (signal) => {
      handle.started = true;
      handle.signal = signal;
      order.push(user);
      return done;
    },
    onWaitExpired: async () => { handle.expired = true; },
    maxRunMs,
    onError: (err) => errors.push(err),
  });
  return handle;
}

const refusal = (user: string, org: string) => {
  const admission = admitBulkSend({ userId: user, orgId: org });
  return admission.ok ? null : admission.error;
};

/** Let queued loops start and finished ones give their place back. */
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  _resetBulkSendQueue();
  order.length = 0;
  errors.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('admitBulkSend — bounds', () => {
  it('runs BULK_SEND_MAX_RUNNING jobs of different organisations at once and makes the next wait', async () => {
    const running = Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => queue(`u${i}`, `org${i}`));
    const waiting = queue('late', 'org_late');
    await tick();
    expect(running.map((h) => h.placed)).toEqual(running.map(() => 'running'));
    expect(running.every((h) => h.started)).toBe(true);
    expect(waiting.placed).toBe('waiting');
    expect(waiting.started).toBe(false);

    running[0]!.finish();
    await tick();
    expect(waiting.started).toBe(true);
  });

  it('gives a user one job, waiting or running, until it has ended', async () => {
    const first = queue('u1', 'org1');
    expect(refusal('u1', 'org1')).toBe(BULK_SEND_USER_BUSY_MESSAGE);
    first.finish();
    await tick();
    expect(refusal('u1', 'org1')).toBeNull();
  });

  it('never gives one organisation every place: its second job waits while a place is free', async () => {
    const a1 = queue('a1', 'orgA');
    const a2 = queue('a2', 'orgA');
    await tick();
    expect(a1.started).toBe(true);
    expect(a2.started).toBe(false);

    // The free place is there for another organisation, at once.
    const b1 = queue('b1', 'orgB');
    await tick();
    expect(b1.placed).toBe('running');
    expect(b1.started).toBe(true);

    a1.finish();
    await tick();
    expect(a2.started).toBe(true);
  });

  it('lets an organisation have BULK_SEND_MAX_WAITING_PER_ORG jobs waiting and refuses the next', () => {
    queue('a0', 'orgA');
    for (let i = 1; i <= BULK_SEND_MAX_WAITING_PER_ORG; i++) queue(`a${i}`, 'orgA');
    expect(refusal('a_more', 'orgA')).toBe(BULK_SEND_ORG_BUSY_MESSAGE);
    // Another organisation is not affected.
    expect(refusal('b1', 'orgB')).toBeNull();
  });

  it('refuses once BULK_SEND_MAX_WAITING jobs wait across the process', () => {
    for (let i = 0; i < BULK_SEND_MAX_RUNNING + BULK_SEND_MAX_WAITING; i++) queue(`u${i}`, `org${i}`);
    expect(refusal('late', 'org_late')).toBe(BULK_SEND_SERVER_BUSY_MESSAGE);
  });

  it('counts a reservation whose job was never written until it is released', () => {
    const admission = admitBulkSend({ userId: 'u1', orgId: 'org1' });
    if (!admission.ok) throw new Error(admission.error);
    expect(hasBulkSendEntry('u1')).toBe(true);
    expect(refusal('u1', 'org1')).toBe(BULK_SEND_USER_BUSY_MESSAGE);
    admission.ticket.release();
    expect(hasBulkSendEntry('u1')).toBe(false);
    expect(refusal('u1', 'org1')).toBeNull();
  });
});

describe('admitBulkSend — fairness between organisations', () => {
  it('two accounts that restart their jobs the moment they end do not shut a third organisation out', async () => {
    // Organisations X and Y hold both places; each restarts as soon as its job ends.
    let x = queue('x', 'orgX');
    let y = queue('y', 'orgY');
    await tick();
    const victim = queue('v', 'orgV');
    await tick();
    expect(victim.started).toBe(false);

    // X ends and restarts in the same tick: the place goes to V, who was never served.
    x.finish();
    await tick();
    x = queue('x', 'orgX');
    await tick();
    expect(victim.started).toBe(true);
    expect(x.started).toBe(false);

    // Y ends and restarts: now X, served longer ago than Y, is next, not Y again.
    y.finish();
    await tick();
    y = queue('y', 'orgY');
    await tick();
    expect(x.started).toBe(true);
    expect(y.started).toBe(false);
  });

  it('serves waiting organisations in turn, least recently served first, arrival breaking ties', async () => {
    const h0 = queue('h0', 'orgH0');
    const h1 = queue('h1', 'orgH1');
    await tick();
    order.length = 0;
    // orgA queues two jobs before orgB and orgC queue one each.
    const a1 = queue('a1', 'orgA');
    queue('a2', 'orgA');
    const b1 = queue('b1', 'orgB');
    queue('c1', 'orgC');

    h0.finish(); await tick(); // a1: the earliest arrival among organisations never served
    h1.finish(); await tick(); // b1: orgA has its one running job, and orgB arrived before orgC
    a1.finish(); await tick(); // c1: never served, so ahead of orgA's second job
    b1.finish(); await tick(); // a2
    expect(order).toEqual(['a1', 'b1', 'c1', 'a2']);
  });
});

describe('admitBulkSend — a place is always given back', () => {
  it('ends a job as not started when it has waited BULK_SEND_MAX_WAIT_MS, and never runs it', async () => {
    const holders = Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => queue(`u${i}`, `org${i}`));
    const waiting = queue('late', 'org_late');
    await vi.advanceTimersByTimeAsync(BULK_SEND_MAX_WAIT_MS - 1);
    expect(waiting.expired).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(waiting.expired).toBe(true);
    expect(isBulkSendLive(waiting.jobId)).toBe(false);

    holders[0]!.finish();
    await tick();
    expect(waiting.started).toBe(false);
    expect(refusal('late', 'org_late')).toBeNull();
  });

  it('takes the place back from a loop that never returns, tells it to stop, and starts the next job', async () => {
    const stuck = Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => queue(`u${i}`, `org${i}`, 1_000));
    const waiting = queue('late', 'org_late');
    await vi.advanceTimersByTimeAsync(999);
    expect(waiting.started).toBe(false);
    expect(stuck[0]!.signal!.stopped()).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(stuck[0]!.signal!.stopped()).toBe(true);
    expect(isBulkSendLive(stuck[0]!.jobId)).toBe(false);
    expect(waiting.started).toBe(true);
    // The stuck user is not locked out either.
    expect(refusal('u0', 'org0')).toBeNull();
  });

  it('gives the place back when the loop throws, and reports the error', async () => {
    const admission = admitBulkSend({ userId: 'u1', orgId: 'org1' });
    if (!admission.ok) throw new Error(admission.error);
    admission.ticket.start('job1', {
      run: async () => { throw new Error('loop failed'); },
      onWaitExpired: async () => undefined,
      maxRunMs: 60_000,
      onError: (err) => errors.push(err),
    });
    await tick();
    expect(errors).toHaveLength(1);
    expect(isBulkSendLive('job1')).toBe(false);
    expect(refusal('u1', 'org1')).toBeNull();
  });
});

describe('stopBulkSend', () => {
  it('takes a waiting job off the queue so it never runs', async () => {
    const holders = Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => queue(`u${i}`, `org${i}`));
    const waiting = queue('late', 'org_late');
    expect(stopBulkSend(waiting.jobId)).toBe('dequeued');
    holders[0]!.finish();
    await tick();
    expect(waiting.started).toBe(false);
    expect(waiting.expired).toBe(false);
    expect(isBulkSendLive(waiting.jobId)).toBe(false);
  });

  it('signals a running job, which keeps its place until its loop returns', async () => {
    const job = queue('u1', 'org1');
    await tick();
    expect(job.signal!.stopped()).toBe(false);
    expect(stopBulkSend(job.jobId)).toBe('signalled');
    expect(job.signal!.stopped()).toBe(true);
    expect(isBulkSendLive(job.jobId)).toBe(true);
    job.finish();
    await tick();
    expect(isBulkSendLive(job.jobId)).toBe(false);
  });

  it('says so when the process holds no such job', () => {
    expect(stopBulkSend('job:nobody')).toBe('absent');
  });
});
