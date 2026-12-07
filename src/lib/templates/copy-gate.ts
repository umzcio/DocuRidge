/**
 * Copies of a template's rows (saving an envelope as a template, and making
 * an envelope from a template: the dashboard, the API, a public form and
 * each bulk-send row) run inside this gate, whoever starts them. A copy
 * loads every field row of its source into the process and writes them back
 * in one interactive transaction that holds a pooled database connection
 * until it commits; a template may hold 2,000 fields. The pool is one
 * process's, shared by every organisation, so the number of copies holding
 * a connection at once is bounded here rather than by whoever asks most:
 *
 *  - TEMPLATE_COPY_MAX_RUNNING copies run at once across the process, a
 *    fixed few connections of the pool whatever the template sizes;
 *  - an organisation runs one copy at a time, even with nobody else waiting
 *    (`shareCeiling`), all its callers together (users, API tokens, public
 *    form visitors, its bulk-send job);
 *  - a free place goes to the waiting organisation that has used the gate
 *    least lately (fair-gate.ts, `rankByShare`), so one that asks without
 *    pause waits behind one that asks rarely;
 *  - a copy waits at most its `queueMs` for a place, and only
 *    TEMPLATE_COPY_MAX_WAITING_PER_ORG of an organisation's copies wait at
 *    once; past either it is refused with TemplateCopyBusyError before its
 *    source is loaded or a transaction is opened.
 *
 * In-process, like the PDF worker's slots (one app process per deployment).
 */

import { fairGate, newFairGateState, type FairGateHolding, type FairGateState } from '../fair-gate';

/** Copies holding a database connection at once, across the process. */
export const TEMPLATE_COPY_MAX_RUNNING = 3;
/** Of those, how many one organisation may hold: one. */
export const TEMPLATE_COPY_MAX_RUNNING_PER_ORG = 1;
/** Copies one organisation may have waiting for a place; one more is refused at once. */
export const TEMPLATE_COPY_MAX_WAITING_PER_ORG = 8;
/** Copies waiting across the process (`makeRoom`: a full list makes room at the expense of the organisation with most waiting). */
export const TEMPLATE_COPY_MAX_WAITING = 64;
/**
 * Longest a copy started by a person (dashboard, API, public form) waits for
 * a place. A copy of a 2,000-field template takes well under a second, so
 * this is several of its organisation's copies ahead of it.
 */
export const TEMPLATE_COPY_QUEUE_MS = 10_000;
/**
 * Longest a bulk-send row waits: the row is one of a job's, run one after
 * another, and it has the row's deadline (runner.ts, 90 s) to finish in, so
 * it waits longer rather than failing the row while its organisation's
 * senders copy templates beside it.
 */
export const TEMPLATE_COPY_BULK_QUEUE_MS = 30_000;

export const TEMPLATE_COPY_BUSY_MESSAGE =
  'Too many documents are being created from templates right now. Try again in a moment.';

export class TemplateCopyBusyError extends Error {
  constructor() {
    super(TEMPLATE_COPY_BUSY_MESSAGE);
    this.name = 'TemplateCopyBusyError';
  }
}

// Shared through globalThis: Next can hold several instances of this module,
// and the bound is process-wide.
const STATE = Symbol.for('docuridge.templateCopies');
const state: FairGateState = ((globalThis as Record<symbol, unknown>)[STATE] ??= newFairGateState()) as FairGateState;

const gate = fairGate<'copy'>(state, {
  capacity: () => TEMPLATE_COPY_MAX_RUNNING,
  reserved: () => ({}),
  sharePerCaller: () => TEMPLATE_COPY_MAX_RUNNING_PER_ORG,
  shareCeiling: () => TEMPLATE_COPY_MAX_RUNNING_PER_ORG,
  maxWaitingPerShare: TEMPLATE_COPY_MAX_WAITING_PER_ORG,
  maxWaiting: TEMPLATE_COPY_MAX_WAITING,
  makeRoom: true,
  // Callers are cheap to make (a public form's visitors, API tokens): the
  // organisation's use ranks first.
  rankByShare: true,
  useHalfLifeMs: 60_000,
  useRemembered: 1_000,
  busy: () => new TemplateCopyBusyError(),
});

/**
 * A place for one copy: resolves once the copy may run, or rejects with
 * TemplateCopyBusyError. Release it in a `finally`.
 */
export function beginTemplateCopy(args: {
  orgId: string;
  /** Who asks within the organisation (a user, a public form): ranks it among its organisation's copies. */
  key: string;
  queueMs?: number;
}): Promise<FairGateHolding> {
  return gate.acquire({
    key: `${args.orgId}:${args.key}`,
    share: args.orgId,
    cls: 'copy',
    units: 1,
    queueMs: args.queueMs ?? TEMPLATE_COPY_QUEUE_MS,
  });
}

/** Copies running and waiting right now (tests and diagnostics). */
export function templateCopiesInFlight(): { held: number; waiting: number } {
  return gate.inFlight();
}
