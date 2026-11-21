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
  bulkSendJobsAhead,
  hasBulkSendEntry,
  isBulkSendLive,
  signalBulkSend,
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

function queue(user: string, org: string, maxRunMs = 24 * 60 * 60_000): Handle {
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

  it('is first come, first served: an organisation\'s second job is passed over only while its first is running', async () => {
    const h0 = queue('h0', 'orgH0');
    const h1 = queue('h1', 'orgH1');
    await tick();
    order.length = 0;
    // orgA queues two jobs before orgB and orgC queue one each.
    const a1 = queue('a1', 'orgA');
    const a2 = queue('a2', 'orgA');
    const b1 = queue('b1', 'orgB');
    const c1 = queue('c1', 'orgC');
    expect([a1, a2, b1, c1].map((h) => bulkSendJobsAhead(h.jobId))).toEqual([0, 1, 2, 3]);

    h0.finish(); await tick(); // a1: the longest-waiting
    h1.finish(); await tick(); // b1: a2 has waited longer, but orgA is running a1
    a1.finish(); await tick(); // a2: now the longest-waiting job that may run
    b1.finish(); await tick(); // c1
    expect(order).toEqual(['a1', 'b1', 'a2', 'c1']);
  });

  it('an organisation that has bulk-sent before is not outranked by a stream of brand-new organisations', async () => {
    // L ran a job earlier.
    const earlier = queue('L1', 'orgL');
    await tick();
    earlier.finish();
    await tick();
    // Two fresh organisations take both places, then L queues its next job.
    const running = [queue('att0', 'fresh0'), queue('att1', 'fresh1')];
    await tick();
    const legit = queue('L1', 'orgL');
    // From now on, every time a place is about to come free, one more fresh organisation is already waiting.
    for (let k = 2; k < 8 && !legit.started; k++) {
      running.push(queue(`att${k}`, `fresh${k}`));
      running.shift()!.finish();
      await tick();
    }
    // L got the first place that came free: nobody who arrived after it went ahead.
    expect(legit.started).toBe(true);
    expect(order.filter((u) => u.startsWith('att'))).toEqual(['att0', 'att1']);
  });

  it.each([0, 1, 5, 12])(
    'a job with %i ahead of it starts after exactly that many starts and one more place, whatever arrives after it',
    async (ahead) => {
      const running = [queue('r0', 'orgR0'), queue('r1', 'orgR1')];
      for (let i = 0; i < ahead; i++) running.push(queue(`w${i}`, `orgW${i}`));
      await tick();
      const victim = queue('v', 'orgV');
      expect(bulkSendJobsAhead(victim.jobId)).toBe(ahead);

      // Places come free one at a time; a new organisation queues before each.
      let released = 0;
      for (let k = 0; !victim.started; k++) {
        running.push(queue(`late${k}`, `orgLate${k}`));
        running.shift()!.finish();
        released += 1;
        await tick();
        expect(released).toBeLessThanOrEqual(ahead + 1);
      }
      expect(released).toBe(ahead + 1);
      expect(order.some((u) => u.startsWith('late'))).toBe(false);
    },
  );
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
    expect(BULK_SEND_MAX_WAIT_MS).toBe(2 * 60 * 60_000);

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

describe('a job whose wait expired', () => {
  it('stays held until its end is written, so nothing takes it for a job a restart left behind', async () => {
    Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => queue(`u${i}`, `org${i}`));
    const admission = admitBulkSend({ userId: 'late', orgId: 'org_late' });
    if (!admission.ok) throw new Error(admission.error);
    let written!: () => void;
    admission.ticket.start('job:late', {
      run: async () => undefined,
      onWaitExpired: () => new Promise<void>((resolve) => { written = resolve; }),
      maxRunMs: 60_000,
      onError: (err) => errors.push(err),
    });
    await vi.advanceTimersByTimeAsync(BULK_SEND_MAX_WAIT_MS);
    expect(isBulkSendLive('job:late')).toBe(true);
    expect(stopBulkSend('job:late')).toBe('absent');
    written();
    await tick();
    expect(isBulkSendLive('job:late')).toBe(false);
  });
});

describe('signalBulkSend', () => {
  it('sets a running job\'s signal and keeps the job held', async () => {
    const job = queue('u1', 'org1');
    await tick();
    expect(signalBulkSend(job.jobId)).toBe('running');
    expect(job.signal!.stopped()).toBe(true);
    expect(isBulkSendLive(job.jobId)).toBe(true);
  });

  it('keeps a waiting job held but never gives it a place', async () => {
    const holders = Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => queue(`u${i}`, `org${i}`));
    const waiting = queue('late', 'org_late');
    const behind = queue('later', 'org_later');
    expect(signalBulkSend(waiting.jobId)).toBe('waiting');
    expect(isBulkSendLive(waiting.jobId)).toBe(true);
    holders[0]!.finish();
    await tick();
    expect(waiting.started).toBe(false);
    expect(behind.started).toBe(true);
    expect(stopBulkSend(waiting.jobId)).toBe('dequeued');
  });

  it('says so when the process holds no such job', () => {
    expect(signalBulkSend('job:nobody')).toBe('absent');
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
