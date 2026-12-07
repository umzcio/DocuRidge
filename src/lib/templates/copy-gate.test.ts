import { afterEach, describe, expect, it } from 'vitest';
import {
  beginTemplateCopy,
  templateCopiesInFlight,
  TemplateCopyBusyError,
  TEMPLATE_COPY_MAX_RUNNING,
  TEMPLATE_COPY_MAX_WAITING_PER_ORG,
} from './copy-gate';
import type { FairGateHolding } from '../fair-gate';

const held: FairGateHolding[] = [];
const take = async (orgId: string, key = 'user:u1', queueMs = 200) => {
  const place = await beginTemplateCopy({ orgId, key, queueMs });
  held.push(place);
  return place;
};

afterEach(() => {
  for (const place of held.splice(0)) place.release();
});

describe('template copy gate', () => {
  it('runs one copy of an organisation at a time, the next once it ends', async () => {
    const first = await take('orgA');
    let second: FairGateHolding | null = null;
    const waiting = take('orgA', 'user:u2', 2_000).then((p) => (second = p));
    await new Promise((r) => setTimeout(r, 20));
    expect(second).toBeNull();
    first.release();
    await waiting;
    expect(second).not.toBeNull();
  });

  it('refuses an organisation\'s copy that waits past its time, before anything is read', async () => {
    await take('orgA');
    await expect(take('orgA', 'user:u2', 50)).rejects.toBeInstanceOf(TemplateCopyBusyError);
  });

  it('runs other organisations\' copies beside it, up to a fixed few across the process', async () => {
    await take('orgA');
    for (let i = 1; i < TEMPLATE_COPY_MAX_RUNNING; i++) await take(`org${i}`);
    expect(templateCopiesInFlight().held).toBe(TEMPLATE_COPY_MAX_RUNNING);
    await expect(take('orgZ', 'user:z', 50)).rejects.toBeInstanceOf(TemplateCopyBusyError);
  });

  it('refuses at once past an organisation\'s waiting copies', async () => {
    await take('orgA');
    // Each is given its place in turn and gives it straight back.
    const waiting = Array.from({ length: TEMPLATE_COPY_MAX_WAITING_PER_ORG }, (_, i) =>
      beginTemplateCopy({ orgId: 'orgA', key: `user:w${i}`, queueMs: 5_000 }).then((p) => p.release()));
    const started = Date.now();
    await expect(take('orgA', 'user:late', 5_000)).rejects.toBeInstanceOf(TemplateCopyBusyError);
    expect(Date.now() - started).toBeLessThan(1_000);
    // Another organisation is not held back by them.
    await expect(take('orgB', 'user:b', 50)).resolves.toBeDefined();
    held.splice(0).forEach((p) => p.release());
    await Promise.all(waiting);
  });
});
