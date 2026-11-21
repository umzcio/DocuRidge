import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A comment and its `comment.added` event are one transaction: the audit
 * chain can refuse the event (a recipient past their comment limit, a chain
 * at its ceiling), and a refused comment must not leave a row behind.
 */
const mocks = vi.hoisted(() => ({
  steps: [] as string[],
  globalCreate: vi.fn(),
  refuse: null as Error | null,
}));

vi.mock('../prisma', () => ({ prisma: { envelopeComment: { create: mocks.globalCreate } } }));
vi.mock('../audit/envelope', () => ({
  recordEnvelopeEvent: async () => {
    throw new Error('the event must be recorded inside the comment\'s transaction');
  },
  commitWithEnvelopeEvents: async (
    envelopeId: string,
    fn: (tx: unknown, record: (e: { type: string; data: unknown }) => Promise<void>) => Promise<unknown>,
  ) => {
    mocks.steps.push(`begin ${envelopeId}`);
    const tx = {
      envelopeComment: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          mocks.steps.push(`comment ${String(data.body)}`);
          return { id: 'c1', ...data };
        },
      },
    };
    try {
      const out = await fn(tx, async (e) => {
        if (mocks.refuse) throw mocks.refuse;
        mocks.steps.push(`event ${e.type} ${JSON.stringify(e.data)}`);
      });
      mocks.steps.push('commit');
      return out;
    } catch (err) {
      mocks.steps.push('rollback');
      throw err;
    }
  },
}));

import { addComment } from './service';
import { EnvelopeEventBudgetError } from '../audit/chain-budget';

const args = { envelopeId: 'env1', body: '  hello  ', authorRecipientId: 'r1', authorName: 'Alice' };

beforeEach(() => {
  mocks.steps.length = 0;
  mocks.refuse = null;
  mocks.globalCreate.mockReset();
});

describe('addComment', () => {
  it('stores the comment and its event in one transaction', async () => {
    await expect(addComment(args)).resolves.toEqual({ id: 'c1' });

    expect(mocks.steps).toEqual([
      'begin env1',
      'comment hello',
      'event comment.added {"commentId":"c1","preview":"hello"}',
      'commit',
    ]);
    expect(mocks.globalCreate).not.toHaveBeenCalled();
  });

  it('SECURITY: rolls the comment back when the chain refuses its event', async () => {
    mocks.refuse = new EnvelopeEventBudgetError('env1', 'comment.added', 'You have reached the comment limit for this document.');

    await expect(addComment(args)).rejects.toBeInstanceOf(EnvelopeEventBudgetError);

    expect(mocks.steps).toEqual(['begin env1', 'comment hello', 'rollback']);
    expect(mocks.globalCreate).not.toHaveBeenCalled();
  });
});
