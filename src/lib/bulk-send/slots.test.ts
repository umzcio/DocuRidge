import { beforeEach, describe, expect, it } from 'vitest';
import {
  BULK_SEND_MAX_RUNNING,
  BULK_SEND_SERVER_BUSY_MESSAGE,
  BULK_SEND_USER_BUSY_MESSAGE,
  _resetBulkSendSlots,
  beginBulkSend,
} from './slots';

function take(userId: string): () => void {
  const slot = beginBulkSend(userId);
  if (!slot.ok) throw new Error(slot.error);
  return slot.release;
}

beforeEach(() => _resetBulkSendSlots());

describe('beginBulkSend', () => {
  it('gives a user one slot at a time, and the next once the first is released', () => {
    const release = take('u1');
    expect(beginBulkSend('u1')).toEqual({ ok: false, error: BULK_SEND_USER_BUSY_MESSAGE });
    release();
    take('u1');
  });

  it('gives out BULK_SEND_MAX_RUNNING slots across users and refuses the next user', () => {
    const releases = Array.from({ length: BULK_SEND_MAX_RUNNING }, (_, i) => take(`u${i}`));
    expect(beginBulkSend('late')).toEqual({ ok: false, error: BULK_SEND_SERVER_BUSY_MESSAGE });
    // A user who already runs a job is told so, not that the server is busy.
    expect(beginBulkSend('u0')).toEqual({ ok: false, error: BULK_SEND_USER_BUSY_MESSAGE });
    releases[0]!();
    take('late');
  });

  it('releases once: a second call does not free a slot the user has taken again', () => {
    const first = take('u1');
    first();
    take('u1');
    first();
    expect(beginBulkSend('u1')).toEqual({ ok: false, error: BULK_SEND_USER_BUSY_MESSAGE });
  });
});
