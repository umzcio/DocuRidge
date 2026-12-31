import { beforeEach, describe, expect, it, vi } from 'vitest';

interface RecipientRow {
  id: string; envelopeId: string; email: string; name: string;
  recipientRole: string; signingStatus: string; signingOrder: number;
  tokenJti: string | null; currentTokenExpiresAt: Date | null;
  consentGivenAt: Date | null; sendStatus: string;
}
interface FieldRow {
  id: string; envelopeId: string; recipientId: string; type: string; required: boolean;
  value: string | null; defaultValue: string | null; meta: unknown;
}
interface State {
  recipients: Map<string, RecipientRow>;
  fields: FieldRow[];
  signatures: Array<Record<string, unknown>>;
  envelope: Record<string, unknown>;
  audit: Array<Record<string, unknown>>;
  sealed: Record<string, unknown> | null;
  attachments?: Map<string, Record<string, unknown>>;
}

const db = vi.hoisted(() => ({
  state: null as unknown as {
    recipients: Map<string, unknown>;
    fields: Array<Record<string, unknown>>;
    signatures: Array<Record<string, unknown>>;
    envelope: Record<string, unknown>;
    audit: Array<Record<string, unknown>>;
    sealed?: Record<string, unknown> | null;
    attachments?: Map<string, Record<string, unknown>>;
  },
  failAuditInsert: false,
  // Settings a test changes, as getEnv() returns them.
  env: {} as Record<string, unknown>,
  // Added to the event count the chain's footprint query reports: a chain too
  // long to build in a test.
  extraChainEvents: 0,
  sendMail: vi.fn(),
  // Runs once when the next transaction opens, before it reads anything, so a
  // test can commit a competing request between another request's
  // pre-transaction checks and its transaction.
  onNextTransaction: null as null | (() => Promise<unknown>),
  // Runs once right after the next transaction commits, before the committing
  // request continues, so a test can land a competing request between two
  // steps of one request (e.g. a signature's commit and its completion).
  onNextCommit: null as null | (() => Promise<unknown>),
  // Runs once on the next user lookup: a sender-side request (a reminder)
  // reads the recipients first and looks up the sender before it pins a link.
  onNextUserLookup: null as null | (() => Promise<unknown>),
  // The envelope's audit-chain advisory lock: held by one transaction until
  // it ends; another taking it waits, then reads the chain as committed.
  chainLock: { owner: null as object | null, waiters: [] as Array<() => void> },
  // The lease of each seal fence raised, and whether lowering one fails.
  fenceLeases: [] as string[],
  failFenceLower: false,
  // Transactions open right now, and builds that ran while one was.
  openTransactions: 0,
  // Attachment storage-path locks (two-key advisory locks on hashtext(path)):
  // held by one transaction until it ends, keyed by path. `pathLockLog` lists
  // each path in the order its lock was granted.
  pathLocks: new Map<string, { owner: object | null; waiters: Array<() => void> }>(),
  pathLockLog: [] as string[],
  // Stands in for deleting an attachment file from storage.
  removeAttachmentFile: vi.fn(async (_relativePath: string) => undefined),
  // Runs once, at the first write a transaction makes after it has read the
  // chain's layout events (a change of recipients, past its layout check):
  // a direct writer's change, committed while that write waited on a row
  // lock, and so seen by every later statement of the transaction (READ
  // COMMITTED). It is applied to the committed rows and to the transaction's.
  raceAfterLayoutCheck: null as null | (() => void),
}));

vi.mock('../prisma', () => {
  type Holder = typeof db.state;
  // Equality plus the few Prisma filter operators lifecycle.ts uses.
  const matchesValue = (actual: unknown, cond: unknown): boolean => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const op = cond as { in?: unknown[]; notIn?: unknown[]; lte?: Date; lt?: Date; gt?: number };
      if (op.in) return op.in.includes(actual);
      if (op.notIn) return !op.notIn.includes(actual);
      if (op.lte) return actual instanceof Date && actual.getTime() <= op.lte.getTime();
      if (op.lt) return actual instanceof Date && actual.getTime() < op.lt.getTime();
      if (op.gt !== undefined) return (typeof actual === 'number' || actual instanceof Date) && Number(actual) > Number(op.gt);
    }
    // A column a row was built without is NULL to the database.
    if (cond === null) return actual === null || actual === undefined;
    return actual === cond;
  };
  // Columns, and `OR` (a reminder's claim of its throttle).
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) =>
      k === 'OR' ? (v as Array<Record<string, unknown>>).some((w) => matches(row, w)) : matchesValue(row[k], v));
  // An audit event filter: columns, `data: { path: [key], equals }` (a
  // JSON-path filter on the event data) and `OR`.
  const matchesEvent = (e: Record<string, unknown>, where: Record<string, unknown>): boolean => {
    const { data: onData, OR: any, ...own } = where as {
      data?: { path: string[]; equals: unknown }; OR?: Array<Record<string, unknown>>;
    };
    return matches(e, own)
      && (!onData || (e.data as Record<string, unknown> | null)?.[onData.path[0]!] === onData.equals)
      && (!any || any.some((w) => matchesEvent(e, w)));
  };
  const copyRecipients = (holder: Holder) =>
    [...holder.recipients.values()].map((r) => ({ ...(r as object) }));
  // Transactions that have read the chain's layout events (`raceAfterLayoutCheck`).
  const layoutChecked = new WeakSet<object>();
  const race = (holder: Holder) => {
    const alter = db.raceAfterLayoutCheck;
    if (!alter || !layoutChecked.has(holder)) return;
    db.raceAfterLayoutCheck = null;
    alter();
    const committed = db.state;
    db.state = holder;
    try {
      alter();
    } finally {
      db.state = committed;
    }
  };
  function client(holder: Holder, tx?: object, envelopeBefore?: Record<string, unknown>): Record<string, unknown> {
    const envelope = holder.envelope;
    return {
      recipient: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          const r = holder.recipients.get(where.id);
          return r
            ? {
                ...r,
                envelope: {
                  ...envelope, createdBy: { name: 'Sender' }, org: {}, meta: null,
                  recipients: copyRecipients(holder),
                  fields: holder.fields.map((f) => ({ ...f })),
                  items: [],
                },
              }
            : null;
        },
        findMany: async () => copyRecipients(holder),
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          const r = [...holder.recipients.values()].find((x) => matches(x as Record<string, unknown>, where));
          return r ? { ...(r as object) } : null;
        },
        // An added recipient is counted against the cap (chain-budget.ts).
        count: async () => holder.recipients.size,
        // A recipient a correction adds after send.
        create: async ({ data }: { data: Record<string, unknown> }) => {
          race(holder);
          const r = { id: `r${holder.recipients.size + 100}`, signingStatus: 'NOT_SIGNED', tokenJti: null, ...data };
          holder.recipients.set(r.id as string, r);
          return { ...r };
        },
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const r = holder.recipients.get(where.id) as Record<string, unknown> | undefined;
          if (!r) throw new Error('Record to update not found.');
          Object.assign(r, data);
          return { ...r };
        },
        updateMany: async ({ where: full, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          race(holder);
          // `envelope: {...}` is a relation filter on the row's envelope: a
          // link is pinned only while it is open (status, and not expired).
          const { envelope: onEnvelope, ...where } = full as {
            envelope?: { status: { in: string[] }; OR: [{ expiresAt: null }, { expiresAt: { gt: Date } }] };
          };
          if (onEnvelope) {
            const expiresAt = envelope.expiresAt as Date | null | undefined;
            const open = onEnvelope.status.in.includes(envelope.status as string)
              && (!expiresAt || expiresAt > onEnvelope.OR[1].expiresAt.gt);
            if (!open) return { count: 0 };
          }
          let count = 0;
          for (const r of holder.recipients.values()) {
            if (matches(r as Record<string, unknown>, where)) {
              Object.assign(r as object, data);
              count++;
            }
          }
          return { count };
        },
        delete: async ({ where }: { where: { id: string } }) => {
          const r = holder.recipients.get(where.id);
          if (!r) throw new Error('Record to delete does not exist.');
          holder.recipients.delete(where.id);
          return r;
        },
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          let count = 0;
          for (const [id, r] of [...holder.recipients]) {
            if (matches(r as Record<string, unknown>, where)) {
              holder.recipients.delete(id);
              count++;
            }
          }
          return { count };
        },
      },
      field: {
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const f = holder.fields.find((x) => x.id === where.id);
          if (!f) throw new Error('Record to update not found.');
          return Object.assign(f, data);
        },
        deleteMany: async ({ where }: { where: { recipientId: string } }) => {
          race(holder);
          const before = holder.fields.length;
          holder.fields = holder.fields.filter((f) => f.recipientId !== where.recipientId);
          return { count: before - holder.fields.length };
        },
        findFirst: async ({ where }: { where: Record<string, unknown> }) =>
          holder.fields.find((f) => matches(f, where)) ?? null,
        // The signing commit reads back what it stored for one recipient, as the seal will read it.
        findMany: async ({ where }: { where: Record<string, unknown> }) =>
          holder.fields.filter((f) => matches(f, where)).map((f) => ({
            envelopeItemId: 'item1', page: 1, x: 0, y: 0, w: 0, h: 0, value: null, meta: null, required: false,
            ...f, attachment: holder.attachments?.get(f.id as string) ?? null,
          })),
      },
      fieldAttachment: {
        // `fieldId: { in }` or `field: { recipientId }` (the attachments of a recipient's fields).
        findMany: async ({ where }: { where: { fieldId?: { in: string[] }; field?: { recipientId: string } } }) =>
          [...(holder.attachments?.values() ?? [])]
            .filter((a) => !where.fieldId || where.fieldId.in.includes(a.fieldId as string))
            .filter((a) => !where.field || holder.fields.some((f) => f.id === a.fieldId && f.recipientId === where.field!.recipientId))
            .map((a) => ({ ...a })),
        deleteMany: async ({ where }: { where: { fieldId: { in: string[] } } }) => {
          let count = 0;
          for (const id of where.fieldId.in) if (holder.attachments?.delete(id)) count++;
          return { count };
        },
        findUnique: async ({ where }: { where: { fieldId: string } }) => holder.attachments?.get(where.fieldId) ?? null,
        count: async ({ where }: { where: Record<string, unknown> }) =>
          [...(holder.attachments?.values() ?? [])].filter((a) => matches(a, where)).length,
        upsert: async ({ where, create, update }: {
          where: { fieldId: string }; create: Record<string, unknown>; update: Record<string, unknown>;
        }) => {
          holder.attachments ??= new Map();
          const existing = holder.attachments.get(where.fieldId);
          const next = existing ? { ...existing, ...update } : { ...create };
          holder.attachments.set(where.fieldId, next);
          return next;
        },
      },
      signature: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          holder.signatures.push(data);
          return data;
        },
        findMany: async ({ where }: { where?: { recipientId?: string | { in: string[] } } } = {}) => {
          const of = where?.recipientId;
          const wanted = (id: unknown) => of === undefined || (typeof of === 'string' ? id === of : of.in.includes(id as string));
          return holder.signatures.filter((s) => wanted(s.recipientId)).map((s) => ({ ...s }));
        },
      },
      envelope: {
        update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(envelope, data),
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          // `recipients: { some: {...} }` is a relation filter on this envelope's recipients.
          const { recipients: related, ...own } = where as { recipients?: { some: Record<string, unknown> } };
          if (!matches(envelope, own)) return { count: 0 };
          if (related && ![...holder.recipients.values()].some((r) => matches(r as Record<string, unknown>, related.some))) {
            return { count: 0 };
          }
          Object.assign(envelope, data);
          return { count: 1 };
        },
        findFirst: async () => ({ ...envelope, recipients: copyRecipients(holder), meta: null }),
        findUnique: async () => ({
          ...envelope,
          recipients: copyRecipients(holder),
          items: [], fields: holder.fields.map((f) => ({ ...f })), meta: null,
        }),
      },
      auditEvent: {
        // Every caller orders by `seq` descending; the chain is kept in `seq` order.
        findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) =>
          holder.audit.filter((e) => !where || matchesEvent(e, where)).at(-1) ?? null,
        count: async ({ where }: { where: Record<string, unknown> }) =>
          holder.audit.filter((e) => matchesEvent(e, where)).length,
        // In `seq` order, as every caller asks for them; routing reads which signings
        // recorded the field rules they were checked under.
        findMany: async ({ where }: { where: Record<string, unknown> }) => {
          const types = (where as { type?: { in?: unknown[] } }).type?.in;
          if (types?.includes('envelope.sent') && types.includes('envelope.corrected')) layoutChecked.add(holder);
          return holder.audit.filter((e) => matchesEvent(e, where)).map((e) => ({ ...e }));
        },
        aggregate: async ({ where }: { where: Record<string, unknown> }) => {
          const found = holder.audit.filter((e) => matchesEvent(e, where));
          return { _count: { _all: found.length }, _max: { createdAt: (found.at(-1)?.createdAt as Date | undefined) ?? null } };
        },
        create: async ({ data }: { data: Record<string, unknown> }) => {
          if (db.failAuditInsert) throw new Error('audit insert failed');
          if (JSON.stringify(data).includes('\\u0000')) {
            throw new Error('unsupported Unicode escape sequence');
          }
          // The column's default, which the chain's thinning reads back.
          holder.audit.push({ createdAt: new Date(), ...data });
          return data;
        },
      },
      user: {
        findUnique: async () => {
          const competing = db.onNextUserLookup;
          db.onNextUserLookup = null;
          if (competing) await competing();
          return { name: 'Sender', email: 'sender@example.com' };
        },
      },
      organisation: { findUnique: async () => null },
      sealedDocument: { findUnique: async () => holder.sealed ?? null },
      // The seal fence (`sealFenceToken`, `sealFenceUntil`), read and written with SQL.
      $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql.join('?');
        if (text.includes('AS "up"')) {
          // As committed, but with this transaction's own status change, as a
          // statement after the chain lock would see it.
          const committed = db.state.envelope;
          const status = envelopeBefore && envelope.status !== envelopeBefore.status ? envelope.status : committed.status;
          return [{
            up: !!committed.sealFenceUntil && ['SENT', 'IN_PROGRESS'].includes(status as string)
              && committed.sealFenceToken !== values[0],
          }];
        }
        // The chain's footprint (chain-budget.ts): its length; these chains are far from any ceiling.
        if (text.includes('FROM "audit_event"')) return [{ events: holder.audit.length + db.extraChainEvents, bytes: 0 }];
        throw new Error(`unexpected raw query: ${text}`);
      },
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql.join('?');
        if (text.includes('SET "sealFenceToken" = ?')) {
          if (!['SENT', 'IN_PROGRESS'].includes(envelope.status as string)) return 0;
          envelope.sealFenceToken = values[0];
          return 1;
        }
        if (text.includes('SET "sealFenceUntil" = (clock_timestamp()')) {
          db.fenceLeases.push(values[0] as string);
          envelope.sealFenceUntil = 'up';
          return 1;
        }
        if (text.includes('"sealFenceUntil" = NULL')) {
          if (db.failFenceLower) throw new Error('connection lost');
          if (envelope.sealFenceToken !== values[1]) return 0;
          envelope.sealFenceUntil = null;
          envelope.sealFenceToken = null;
          return 1;
        }
        if (sql.join('').includes('hashtext(')) {
          if (!tx) throw new Error('an attachment path lock outside a transaction is released at once');
          const path = values.at(-1) as string;
          let lock = db.pathLocks.get(path);
          if (!lock) db.pathLocks.set(path, (lock = { owner: null, waiters: [] }));
          if (lock.owner === tx) return 0;
          while (lock.owner) await new Promise<void>((resolve) => lock!.waiters.push(resolve));
          lock.owner = tx;
          db.pathLockLog.push(path);
          return 0;
        }
        if (!tx || !sql.join('').includes('pg_advisory_xact_lock')) return 0;
        const lock = db.chainLock;
        if (lock.owner === tx) return 0;
        while (lock.owner) await new Promise<void>((resolve) => lock.waiters.push(resolve));
        lock.owner = tx;
        // Appends always take the lock first, so this transaction has written
        // no events yet: read the chain as committed now, as Postgres would.
        holder.audit = [...db.state.audit];
        return 0;
      },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const competing = db.onNextTransaction;
        db.onNextTransaction = null;
        if (competing) await competing();
        const txId = {};
        const envelopeBefore = { ...holder.envelope };
        db.openTransactions++;
        const draft = {
          recipients: structuredClone(holder.recipients),
          fields: structuredClone(holder.fields),
          signatures: [...holder.signatures],
          envelope: { ...holder.envelope },
          audit: [...holder.audit],
          sealed: holder.sealed,
          attachments: new Map(holder.attachments ?? []),
        };
        let result: unknown;
        try {
          result = await fn(client(draft, txId, envelopeBefore));
        } finally {
          db.openTransactions--;
          const lock = db.chainLock;
          if (lock.owner === txId) {
            lock.owner = null;
            lock.waiters.splice(0).forEach((wake) => wake());
          }
          for (const pathLock of db.pathLocks.values()) {
            if (pathLock.owner !== txId) continue;
            pathLock.owner = null;
            pathLock.waiters.splice(0).forEach((wake) => wake());
          }
        }
        // Write back only the envelope columns this transaction changed, so one
        // that merely read the row cannot undo another's committed update.
        const { envelope: draftEnvelope, ...rest } = draft;
        Object.assign(holder, rest);
        const changed = Object.keys({ ...envelopeBefore, ...draftEnvelope })
          .filter((k) => (draftEnvelope as Record<string, unknown>)[k] !== (envelopeBefore as Record<string, unknown>)[k]);
        if (changed.length > 0) {
          holder.envelope = { ...holder.envelope };
          for (const k of changed) holder.envelope[k] = (draftEnvelope as Record<string, unknown>)[k];
        }
        const afterCommit = db.onNextCommit;
        db.onNextCommit = null;
        if (afterCommit) await afterCommit();
        return result;
      },
    };
  }
  const prisma = new Proxy({}, { get: (_t, key) => client(db.state)[key as string] });
  return { prisma };
});
vi.mock('../crypto/org-key', () => ({
  getOrCreateOrgKey: async () => ({ keyId: 'k1' }),
  signHexWithKey: async () => 'sig',
}));
vi.mock('../webhooks/dispatch', () => ({ dispatchWebhooks: vi.fn() }));
vi.mock('../mail', () => ({ sendMail: db.sendMail }));
vi.mock('../env', () => ({
  getEnv: () => ({
    PUBLIC_URL: 'https://docs.example.edu',
    JWS_SIGNING_TOKEN_SECRET: 'test-signing-secret-test-signing-secret',
    ...db.env,
  }),
}));
vi.mock('../pdf/seal', () => ({ buildSealedEnvelope: vi.fn(), persistSealedEnvelope: vi.fn() }));
vi.mock('../storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../storage')>()),
  removeAttachmentFile: db.removeAttachmentFile,
}));
// Seal failures are logged at error level by design; keep the test output clean.
vi.mock('../logger', () => {
  const quiet = (): Record<string, unknown> => ({ info() {}, warn() {}, error() {}, debug() {}, child: quiet });
  return { childLogger: quiet, getLogger: quiet };
});

import {
  SEAL_FENCE_LEASE_MS,
  completeRecipientSigning,
  declineEnvelope,
  expireEnvelope,
  loadSigningSession,
  mintFreshTokenForRecipient,
  reassignRecipient,
  rebindRecipient,
  RecipientChangedError,
  recordConsent,
  recordRecipientOpened,
  removePendingRecipient,
  sendReminderToNextSigner,
  retryEnvelopeSealing,
  attachRecipientFile,
  voidEnvelope,
  withLayout,
  checkLayoutBeforeChange,
} from './lifecycle';
import { LayoutBindingError, SettledRuleInputError } from './signing-binding';
import { mintSigningToken } from '../signing/token';
import { buildSealedEnvelope, persistSealedEnvelope, type SealedBuild } from '../pdf/seal';
import { PdfComplexityError } from '../pdf/seal-limits';
import { SealedContentStructureError } from '../pdf/page-tree';
import { CanonicalCheckDeferredError, CanonicalCopyFaultSealError, CanonicalSealSourceError } from '../pdf/seal-errors';
import { PdfDecodeLimitError, getPdfDecodeLimits } from '../pdf/decode-limits';
import { PdfWorkerError } from '../pdf-worker/errors';
import { busySealRetriesPending, clearBusySealRetries, runBusySealRetriesNow } from './seal-retry';
import { VOID_REASON_MAX } from './void-reason';
import { AttachmentValidationError } from '../storage';
import { dispatchWebhooks } from '../webhooks/dispatch';
import { EnvelopeEventRepeatedError, MAX_SEAL_FENCE_MS, SEAL_FENCE_WAIT_MS, commitWithEnvelopeEvents, prepareEnvelopeEvent, recordEnvelopeEvent } from '../audit/envelope';
import { CHAIN_APPEND_MAX, MAILS_RESERVED_PER_RECIPIENT, getChainSealMax } from '../audit/chain-budget';
import { USER_AGENT_MAX_LENGTH } from '../util';
import { envelopeLayout, readEnvelopeLayout, readSigningBinding, shownFieldsDigest, signingBinding, stampedField, storedValueDigest, titleDigest } from '../audit/binding';
import { SealBindingError, assertRecipientsMatchChain, type BindingSource } from '../audit/seal-binding';
import { FIELD_VISIBILITY_VERSION } from '../fields/visibility';
import { solidPng } from '../verify/__fixtures__/sealed-pdf';

/**
 * Stand-ins for the two halves of sealing. The build snapshots the recipients
 * and the audit chain head as they are when it runs and, given `completion`,
 * precomputes envelope.completed after that head (as the real one does);
 * the persist stores a SealedDocument once, for a COMPLETED envelope only.
 */
async function fakeBuild(args?: Parameters<typeof buildSealedEnvelope>[0]): Promise<SealedBuild> {
  const recipients = [...db.state.recipients.values()].map((r) => {
    const row = r as RecipientRow & { signedAt?: Date | null };
    return {
      id: row.id, name: row.name, email: row.email, role: row.recipientRole,
      signingOrder: row.signingOrder, signingStatus: row.signingStatus,
      signedAt: row.signedAt ? row.signedAt.toISOString() : null,
    };
  });
  const head = db.state.audit.at(-1) as { seq: number; eventHash: string } | undefined;
  const completionEvent = args?.completion
    ? await prepareEnvelopeEvent({
        key: { keyId: 'k1' } as never,
        prior: head ? { seq: head.seq, eventHash: head.eventHash } : null,
        createdAt: args.completion.completedAt,
        event: { envelopeId: 'env1', type: 'envelope.completed', ...args.completion.actor },
      })
    : undefined;
  return {
    envelopeId: 'env1', orgId: 'org1', bytes: Buffer.from('%PDF-sealed'), sha256: 'f'.repeat(64),
    manifest: {}, manifestSignature: 'sig', chainHeadHash: completionEvent?.eventHash ?? head?.eventHash ?? '0'.repeat(64),
    signedByKeyId: 'k1', signedByPqKeyId: 'pq1', sourceDocumentCount: 1, recipients, completionEvent,
  };
}
async function fakePersist(): Promise<'sealed' | 'already_sealed' | 'not_completed'> {
  if (db.state.envelope.status !== 'COMPLETED') return 'not_completed';
  if (db.state.sealed) return 'already_sealed';
  db.state.sealed = { envelopeId: 'env1' };
  return 'sealed';
}

let reassign: {
  envelopeId: string; recipientId: string; jti: string; newEmail: string; newName: string;
  ipAddress: string; userAgent: string; reason?: string;
};

let originalToken: string;
let originalJti: string;

beforeEach(async () => {
  db.failAuditInsert = false;
  db.env = {};
  db.extraChainEvents = 0;
  db.onNextTransaction = null;
  db.onNextCommit = null;
  db.onNextUserLookup = null;
  db.sendMail.mockReset();
  vi.mocked(buildSealedEnvelope).mockReset().mockImplementation(fakeBuild);
  clearBusySealRetries();
  vi.mocked(persistSealedEnvelope).mockReset().mockImplementation(fakePersist);
  vi.mocked(dispatchWebhooks).mockClear();
  db.sendMail.mockResolvedValue({ delivered: true, refusedByAllowlist: false, messageId: 'm1' });
  const minted = await mintSigningToken({ envelopeId: 'env1', recipientId: 'r1' });
  originalToken = minted.token;
  originalJti = minted.jti;
  reassign = {
    envelopeId: 'env1', recipientId: 'r1', jti: minted.jti,
    newEmail: 'mallory@example.com', newName: 'Mallory',
    ipAddress: '203.0.113.9', userAgent: 'vitest',
  };
  const recipient: RecipientRow = {
    id: 'r1', envelopeId: 'env1', email: 'alice@example.com', name: 'Alice',
    recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', signingOrder: 1,
    tokenJti: minted.jti, currentTokenExpiresAt: minted.expiresAt,
    consentGivenAt: new Date(), sendStatus: 'SENT',
  };
  db.chainLock = { owner: null, waiters: [] };
  db.pathLocks = new Map();
  db.pathLockLog = [];
  db.removeAttachmentFile.mockReset().mockResolvedValue(undefined);
  db.openTransactions = 0;
  db.fenceLeases = [];
  db.failFenceLower = false;
  db.state = {
    recipients: new Map([['r1', recipient]]),
    envelope: {
      id: 'env1', orgId: 'org1', title: 'Contract', message: null, status: 'IN_PROGRESS',
      routingMode: 'PARALLEL', expiresAt: null, createdById: 'u1',
    },
    fields: [],
    signatures: [],
    audit: [],
    sealed: null,
  } satisfies State;
});

function row(): RecipientRow {
  return db.state.recipients.get('r1') as RecipientRow;
}

describe('reassignRecipient atomicity', () => {
  it('leaves the recipient and its original link untouched when the audit append fails', async () => {
    db.failAuditInsert = true;
    await expect(reassignRecipient(reassign)).rejects.toThrow(/audit insert failed/);

    expect(row().email).toBe('alice@example.com');
    expect(row().name).toBe('Alice');
    expect(row().consentGivenAt).not.toBeNull();
    expect(db.state.audit).toHaveLength(0);
    expect(db.sendMail).not.toHaveBeenCalled();

    db.failAuditInsert = false;
    const session = await loadSigningSession(originalToken);
    expect(session.ok).toBe(true);
    if (session.ok) expect(session.recipient.email).toBe('alice@example.com');
  });

  it('records the identity change and revokes the original link in the same commit', async () => {
    await reassignRecipient({ ...reassign, reason: 'out of office' });

    expect(row().email).toBe('mallory@example.com');
    const event = db.state.audit.find((e) => e.type === 'recipient.reassigned');
    expect(event?.data).toMatchObject({
      fromEmail: 'alice@example.com', toEmail: 'mallory@example.com', reason: 'out of office',
    });
    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
  });

  it('cannot be made to skip its audit event with a NUL in the reason', async () => {
    await reassignRecipient({ ...reassign, reason: 'bye\u0000' });

    const event = db.state.audit.find((e) => e.type === 'recipient.reassigned');
    expect(event?.data).toMatchObject({ reason: 'bye' });
    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
  });

  it('keeps the reassignment committed when only the invite email fails', async () => {
    db.sendMail.mockResolvedValue({ delivered: false, refusedByAllowlist: false });
    await reassignRecipient(reassign);

    expect(row().email).toBe('mallory@example.com');
    expect(row().sendStatus).toBe('FAILED');
    expect(db.state.audit.map((e) => e.type)).toEqual(['recipient.reassigned', 'email.failed']);
  });
});

describe('other recipient transitions commit with their audit event', () => {
  const ctx = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti, ipAddress: '203.0.113.9', userAgent: 'vitest',
  });

  it('does not leave an unaudited decline behind', async () => {
    db.failAuditInsert = true;
    await expect(declineEnvelope({ ...ctx(), reason: 'no' })).rejects.toThrow();
    expect(row().signingStatus).toBe('NOT_SIGNED');
    expect(db.state.envelope.status).toBe('IN_PROGRESS');

    db.failAuditInsert = false;
    await declineEnvelope({ ...ctx(), reason: 'no' });
    expect(row().signingStatus).toBe('DECLINED');
    expect(db.state.envelope.status).toBe('DECLINED');
    expect(db.state.audit.map((e) => e.type)).toEqual(['recipient.declined']);
  });

  it('does not record consent without its audit event', async () => {
    row().consentGivenAt = null;
    db.failAuditInsert = true;
    await expect(recordConsent({ ...ctx(), disclosureVersion: 'v1' })).rejects.toThrow();
    expect(row().consentGivenAt).toBeNull();
  });
});

describe('concurrent changes to one pending recipient', () => {
  const submit = () => ({
    envelopeId: 'env1',
    recipientId: 'r1',
    jti: originalJti,
    ipAddress: '203.0.113.9',
    userAgent: 'vitest',
    fieldValues: {},
    typedSignature: 'Alice Signer',
  });
  const replaceWithBob = () => ({
    recipientId: 'r1',
    from: { email: 'alice@example.com' },
    to: { email: 'bob@example.com', name: 'Bob' },
    data: { lastReminderSentAt: null },
    event: {
      envelopeId: 'env1',
      type: 'envelope.corrected' as const,
      actorUserId: 'u1',
      data: { operation: 'replaceRecipient' },
    },
    invite: null,
  });
  const removal = () => ({
    envelopeId: 'env1',
    recipientId: 'r1',
    event: {
      envelopeId: 'env1',
      type: 'envelope.corrected' as const,
      actorUserId: 'u1',
      data: { operation: 'removeRecipient' },
    },
  });

  beforeEach(() => {
    db.state.fields.push({
      id: 'f1', envelopeId: 'env1', recipientId: 'r1', type: 'SIGNATURE', required: true,
      value: null, defaultValue: null, meta: null,
    });
    // A second pending signer keeps the envelope open after r1 signs.
    db.state.recipients.set('r2', {
      id: 'r2', envelopeId: 'env1', email: 'carol@example.com', name: 'Carol',
      recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', signingOrder: 2,
      tokenJti: null, currentTokenExpiresAt: null, consentGivenAt: null, sendStatus: 'SENT',
    });
  });

  const types = () => db.state.audit.map((e) => e.type);

  it('refuses a reassignment that lands after the recipient signed', async () => {
    db.onNextTransaction = () => completeRecipientSigning(submit());

    await expect(reassignRecipient(reassign)).rejects.toThrow(/already signed or was changed/i);

    expect(row()).toMatchObject({ email: 'alice@example.com', name: 'Alice', signingStatus: 'SIGNED' });
    expect(db.state.signatures).toHaveLength(1);
    expect(types()).not.toContain('recipient.reassigned');
    expect(db.sendMail).not.toHaveBeenCalled();
  });

  it('refuses a signature submitted on a link that was reassigned meanwhile', async () => {
    db.onNextTransaction = () => reassignRecipient(reassign);

    await expect(completeRecipientSigning(submit())).rejects.toThrow(/no longer valid/i);

    expect(row()).toMatchObject({ email: 'mallory@example.com', signingStatus: 'NOT_SIGNED' });
    expect(db.state.signatures).toHaveLength(0);
    expect(db.state.fields[0]!.value).toBeNull();
    expect(types()).not.toContain('recipient.signed');
    expect(types()).not.toContain('recipient.field_filled');
  });

  it('records one signature when the same submission arrives twice', async () => {
    db.onNextTransaction = () => completeRecipientSigning(submit());

    await expect(completeRecipientSigning(submit())).rejects.toThrow(/no longer valid/i);

    expect(db.state.signatures).toHaveLength(1);
    expect(types().filter((t) => t === 'recipient.signed')).toHaveLength(1);
  });

  it('refuses a correction that replaces a recipient who just signed', async () => {
    db.onNextTransaction = () => completeRecipientSigning(submit());

    await expect(rebindRecipient(replaceWithBob())).rejects.toThrow(/already signed or was changed/i);

    expect(row()).toMatchObject({ email: 'alice@example.com', signingStatus: 'SIGNED' });
    expect(types()).not.toContain('envelope.corrected');
  });

  it('refuses a correction based on an identity that changed meanwhile', async () => {
    db.onNextTransaction = () => reassignRecipient(reassign);

    await expect(rebindRecipient(replaceWithBob())).rejects.toThrow(/already signed or was changed/i);

    expect(row().email).toBe('mallory@example.com');
    expect(types()).not.toContain('envelope.corrected');
  });

  it('refuses to remove a recipient who just signed and keeps their fields', async () => {
    db.onNextTransaction = () => completeRecipientSigning(submit());

    await expect(removePendingRecipient(removal())).rejects.toThrow(/signed or changed/i);

    expect(row()).toMatchObject({ signingStatus: 'SIGNED' });
    expect(db.state.fields.map((f) => f.id)).toEqual(['f1']);
    expect(types()).not.toContain('envelope.corrected');
  });

  it('removes a still-pending recipient with its fields', async () => {
    await removePendingRecipient(removal());

    expect(db.state.recipients.has('r1')).toBe(false);
    expect(db.state.fields).toHaveLength(0);
    expect(types()).toEqual(['envelope.corrected']);
  });

  it('refuses a signature once the recipient was removed', async () => {
    db.onNextTransaction = () => removePendingRecipient(removal());

    await expect(completeRecipientSigning(submit())).rejects.toThrow(/no longer valid/i);

    expect(db.state.signatures).toHaveLength(0);
    expect(types()).toEqual(['envelope.corrected']);
  });
});

describe('a superseded link can never write its jti back', () => {
  const adminCtx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
  const opened = (jti: string) => ({
    envelopeId: 'env1', recipientId: 'r1', jti, ipAddress: '198.51.100.7', userAgent: 'old-link',
  });
  const replaceWithBob = (withInvite: boolean) => ({
    recipientId: 'r1',
    from: { email: 'alice@example.com' },
    to: { email: 'bob@example.com', name: 'Bob' },
    event: { envelopeId: 'env1', type: 'envelope.corrected' as const, actorUserId: 'u1', data: {} },
    invite: withInvite
      ? { envelopeId: 'env1', orgId: 'org1', senderName: 'Sender', documentTitle: 'Contract' }
      : null,
  });
  const types = () => db.state.audit.map((e) => e.type);
  /** The token in the most recent invite email. */
  function mailedToken(): string {
    const mail = db.sendMail.mock.calls.at(-1)?.[0] as { text: string };
    return decodeURIComponent(/\/sign\/([^\s"<]+)/.exec(mail.text)![1]!);
  }

  it('refuses a page open on a link that was reassigned between its check and its write', async () => {
    const session = await loadSigningSession(originalToken);
    expect(session.ok).toBe(true);
    db.onNextTransaction = () => reassignRecipient(reassign);

    await expect(recordRecipientOpened(opened(originalJti))).resolves.toBe(false);

    const newToken = mailedToken();
    expect(row().email).toBe('mallory@example.com');
    expect(row().tokenJti).not.toBe(originalJti);
    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
    expect((await loadSigningSession(newToken)).ok).toBe(true);
    expect(types()).not.toContain('recipient.opened');
  });

  it('refuses a page open on a link the sender replaced meanwhile', async () => {
    db.onNextTransaction = () => rebindRecipient(replaceWithBob(true));

    await expect(recordRecipientOpened(opened(originalJti))).resolves.toBe(false);

    expect(row()).toMatchObject({ email: 'bob@example.com', readStatus: 'NOT_OPENED' });
    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
    expect((await loadSigningSession(mailedToken())).ok).toBe(true);
    expect(types()).not.toContain('recipient.opened');
  });

  it('does not let the old link view the row after a replacement that sent no invite', async () => {
    await rebindRecipient(replaceWithBob(false));

    expect(row()).toMatchObject({ email: 'bob@example.com', tokenJti: null });
    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
  });

  it('refuses a page open after a reminder re-pinned the link', async () => {
    await sendReminderToNextSigner({ ctx: adminCtx, envelopeId: 'env1' });
    const reminded = mailedToken();

    await expect(recordRecipientOpened(opened(originalJti))).resolves.toBe(false);

    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
    expect((await loadSigningSession(reminded)).ok).toBe(true);
  });

  it('records the open for the current link', async () => {
    await expect(recordRecipientOpened(opened(originalJti))).resolves.toBe(true);

    expect(row()).toMatchObject({ readStatus: 'OPENED', tokenJti: originalJti });
    expect(db.state.audit.find((e) => e.type === 'recipient.opened'))
      .toMatchObject({ actorEmail: 'alice@example.com' });
  });

  it('does not record consent for the new person from the old link', async () => {
    row().consentGivenAt = null;
    db.onNextTransaction = () => reassignRecipient(reassign);

    await expect(recordConsent({ ...opened(originalJti), disclosureVersion: 'v1' })).resolves.toBe(false);

    expect(row()).toMatchObject({ email: 'mallory@example.com', consentGivenAt: null });
    expect(types()).not.toContain('recipient.consent_given');
  });

  it('does not let the old link reassign the replacement person away', async () => {
    // The old link's session was checked before the sender replaced Alice;
    // reassignRecipient then reads the row as it is now (Bob's).
    expect((await loadSigningSession(originalToken)).ok).toBe(true);
    await rebindRecipient(replaceWithBob(true));

    await expect(reassignRecipient(reassign)).rejects.toThrow(/already signed or was changed/i);

    expect(row().email).toBe('bob@example.com');
    expect(types()).not.toContain('recipient.reassigned');
  });

  it('does not mail a reminder link to the person a recipient was replaced by meanwhile', async () => {
    // The reminder reads the row (Alice) before the replacement commits; its
    // pin has to notice the identity changed underneath it.
    db.onNextUserLookup = () => rebindRecipient(replaceWithBob(false));

    await expect(sendReminderToNextSigner({ ctx: adminCtx, envelopeId: 'env1' })).rejects.toThrow(/already signed or was changed/i);
    expect(db.sendMail).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ email: 'bob@example.com', tokenJti: null });
  });

  it('pins a fresh in-app link and burns the emailed one', async () => {
    const { token } = await mintFreshTokenForRecipient({ envelopeId: 'env1', recipientId: 'r1' });

    expect(await loadSigningSession(originalToken)).toEqual({ ok: false, reason: 'consumed' });
    expect((await loadSigningSession(token)).ok).toBe(true);
  });
});

describe('terminal transitions: exactly one of sign, decline, void, expiry, completion wins', () => {
  const adminCtx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
  const submit = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti,
    ipAddress: '203.0.113.9', userAgent: 'vitest', fieldValues: {}, typedSignature: 'Alice Signer',
  });
  const decline = (recipientId: string, jti: string) => ({
    envelopeId: 'env1', recipientId, jti, reason: 'no', ipAddress: '203.0.113.9', userAgent: 'vitest',
  });
  const types = () => db.state.audit.map((e) => e.type);
  const r2 = () => db.state.recipients.get('r2') as RecipientRow;

  beforeEach(() => {
    db.state.fields.push({
      id: 'f1', envelopeId: 'env1', recipientId: 'r1', type: 'SIGNATURE', required: true,
      value: null, defaultValue: null, meta: null,
    });
    db.state.recipients.set('r2', {
      id: 'r2', envelopeId: 'env1', email: 'carol@example.com', name: 'Carol',
      recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', signingOrder: 2,
      tokenJti: 'carol-jti', currentTokenExpiresAt: null, consentGivenAt: new Date(), sendStatus: 'SENT',
    });
  });

  function expectNotCompleted() {
    expect(persistSealedEnvelope).not.toHaveBeenCalled();
    expect(types()).not.toContain('envelope.completed');
    expect(db.sendMail).not.toHaveBeenCalled();
  }

  it('decline then sign on the same link: the decline wins, the signature writes nothing', async () => {
    db.onNextTransaction = () => declineEnvelope(decline('r1', originalJti));

    await expect(completeRecipientSigning(submit())).rejects.toThrow(/no longer valid/i);

    expect(row().signingStatus).toBe('DECLINED');
    expect(db.state.envelope.status).toBe('DECLINED');
    expect(db.state.signatures).toHaveLength(0);
    expect(types()).toEqual(['recipient.declined']);
  });

  it('sign then decline on the same link: the signature wins, the decline writes nothing', async () => {
    db.onNextTransaction = () => completeRecipientSigning(submit());

    await expect(declineEnvelope(decline('r1', originalJti))).rejects.toThrow(/no longer valid/i);

    expect(row().signingStatus).toBe('SIGNED');
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.signatures).toHaveLength(1);
    expect(types()).not.toContain('recipient.declined');
  });

  it('refuses a decline from a superseded link', async () => {
    await expect(declineEnvelope(decline('r1', 'some-older-jti'))).rejects.toThrow(/no longer valid/i);

    expect(row().signingStatus).toBe('NOT_SIGNED');
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(types()).toEqual([]);
  });

  it("refuses a signature once another signer's decline closed the envelope", async () => {
    db.onNextTransaction = () => declineEnvelope(decline('r2', 'carol-jti'));

    await expect(completeRecipientSigning(submit())).rejects.toThrow(/no longer awaiting signature/i);

    expect(row().signingStatus).toBe('NOT_SIGNED');
    expect(db.state.envelope.status).toBe('DECLINED');
    expect(db.state.signatures).toHaveLength(0);
    expect(types()).toEqual(['recipient.declined']);
  });

  it("refuses another signer's decline once completion claimed the envelope", async () => {
    r2().signingStatus = 'SIGNED';
    r2().tokenJti = 'carol-jti';
    await completeRecipientSigning(submit());
    expect(db.state.envelope.status).toBe('COMPLETED');

    // Carol's row is SIGNED, so take a third, still-pending recipient.
    db.state.recipients.set('r3', { ...r2(), id: 'r3', signingStatus: 'NOT_SIGNED', tokenJti: 'dan-jti' });
    await expect(declineEnvelope(decline('r3', 'dan-jti'))).rejects.toThrow(/no longer awaiting signature/i);
    expect(db.state.envelope.status).toBe('COMPLETED');
  });

  it('completes and seals when nothing intervenes', async () => {
    r2().signingStatus = 'SIGNED';

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(buildSealedEnvelope).toHaveBeenCalledTimes(1);
    expect(persistSealedEnvelope).toHaveBeenCalledTimes(1);
    expect(types().filter((t) => t === 'envelope.completed')).toHaveLength(1);
  });

  it('does not complete when another signer declined after the last signature committed', async () => {
    db.onNextCommit = () => declineEnvelope(decline('r2', 'carol-jti'));

    await completeRecipientSigning(submit());

    expect(row().signingStatus).toBe('SIGNED');
    expect(r2().signingStatus).toBe('DECLINED');
    expect(db.state.envelope.status).toBe('DECLINED');
    expectNotCompleted();
  });

  it('does not complete or seal when the sender voids as completion is claimed', async () => {
    r2().signingStatus = 'SIGNED';
    // After the signature commits, land the void just as the completion
    // transaction opens (after advanceOrComplete has read the envelope).
    db.onNextCommit = async () => {
      db.onNextTransaction = () => voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason: 'withdrawn' });
    };

    await completeRecipientSigning(submit());

    expect(db.state.envelope.status).toBe('VOIDED');
    expectNotCompleted();
  });

  it('completes rather than expires when the deadline passes after the last signature committed', async () => {
    // Everyone signed in time; only the seal was outstanding, so expiry
    // (which needs a pending recipient) leaves the envelope to its claim.
    r2().signingStatus = 'SIGNED';
    db.onNextCommit = async () => {
      db.onNextTransaction = async () => {
        db.state.envelope.expiresAt = new Date(Date.now() - 1000);
        await expireEnvelope('env1');
      };
    };

    await completeRecipientSigning(submit());

    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(types()).not.toContain('envelope.expired');
  });

  it('does not complete or seal once the envelope expired with a recipient still pending', async () => {
    db.state.envelope.expiresAt = new Date(Date.now() - 1000);
    await expireEnvelope('env1');

    await expect(completeRecipientSigning(submit())).rejects.toThrow(/no longer awaiting signature/i);

    expect(db.state.envelope.status).toBe('EXPIRED');
    expectNotCompleted();
  });

  it('refuses to void an envelope that completed meanwhile', async () => {
    r2().signingStatus = 'SIGNED';
    db.onNextTransaction = () => completeRecipientSigning(submit());

    await expect(voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason: 'late' }))
      .rejects.toThrow(/cannot be voided/i);

    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(types()).not.toContain('envelope.voided_by_sender');
  });

  it('SECURITY: refuses a void reason over VOID_REASON_MAX before writing anything', async () => {
    // Defence in depth for any caller that skips its own bound: the reason is
    // stored in voidReason and in the append-only audit chain.
    await expect(voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason: 'x'.repeat(VOID_REASON_MAX + 1) }))
      .rejects.toThrow(/at most 1000 characters/);

    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.envelope.voidReason).toBeUndefined();
    expect(types()).not.toContain('envelope.voided_by_sender');
  });

  it('voids with a reason of exactly VOID_REASON_MAX characters', async () => {
    const reason = 'x'.repeat(VOID_REASON_MAX);
    await voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason });

    expect(db.state.envelope).toMatchObject({ status: 'VOIDED', voidReason: reason });
    expect(db.state.audit.find((e) => e.type === 'envelope.voided_by_sender')?.data).toEqual({ reason });
  });
});

describe('completion: build the seal, then claim, then persist, then notify', () => {
  const adminCtx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
  const submit = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti,
    ipAddress: '203.0.113.9', userAgent: 'vitest', fieldValues: {}, typedSignature: 'Alice Signer',
  });
  const types = () => db.state.audit.map((e) => e.type);
  const tooComplex = () => new PdfComplexityError('pages', 'PDF has more than 2000 pages');

  beforeEach(() => {
    db.state.fields.push({
      id: 'f1', envelopeId: 'env1', recipientId: 'r1', type: 'SIGNATURE', required: true,
      value: null, defaultValue: null, meta: null,
    });
  });

  it('builds while the envelope still awaits signatures, before anything is claimed', async () => {
    const statusAtBuild: unknown[] = [];
    vi.mocked(buildSealedEnvelope).mockImplementation(async (args) => {
      statusAtBuild.push(db.state.envelope.status);
      return fakeBuild(args);
    });

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    expect(statusAtBuild).toEqual(['IN_PROGRESS']);
    expect(persistSealedEnvelope).toHaveBeenCalledTimes(1);
    expect(db.state.sealed).toBeTruthy();
    expect(types()).toEqual(['recipient.signed', 'envelope.completed']);
    // The signer's completion mail (the fake has no sender), only once the seal is stored.
    expect(db.sendMail).toHaveBeenCalledTimes(1);
  });

  it('stores exactly the envelope.completed the seal was built with, at its completion time', async () => {
    await completeRecipientSigning(submit());

    const built = await vi.mocked(buildSealedEnvelope).mock.results[0]!.value as SealedBuild;
    const sealed = built.completionEvent!;
    const stored = db.state.audit.at(-1)!;
    expect(stored).toMatchObject({
      type: 'envelope.completed', seq: sealed.seq, prevHash: sealed.prevHash,
      eventHash: sealed.eventHash, signature: sealed.signature, createdAt: sealed.createdAt,
      ipAddress: '203.0.113.9', userAgent: 'vitest',
    });
    expect(db.state.envelope.completedAt).toEqual(sealed.createdAt);
    expect(vi.mocked(persistSealedEnvelope).mock.calls[0]![0].chainHeadHash).toBe(stored.eventHash);
  });

  it('rebuilds when an event is appended between the build and the claim, so none is missing from the seal', async () => {
    vi.mocked(buildSealedEnvelope).mockImplementationOnce(async (args) => {
      const build = await fakeBuild(args);
      // e.g. a concurrent seal_failed, or a comment, lands after the build read the chain.
      await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
      return build;
    });

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    expect(buildSealedEnvelope).toHaveBeenCalledTimes(2);
    expect(types()).toEqual(['recipient.signed', 'comment.added', 'envelope.completed']);
    const comment = db.state.audit[1]!;
    const persisted = vi.mocked(persistSealedEnvelope).mock.calls[0]![0];
    expect(persisted.completionEvent!.prevHash).toBe(comment.eventHash);
    expect(db.state.audit.at(-1)!.eventHash).toBe(persisted.completionEvent!.eventHash);
  });

  it('gives back the memory a build holds when its claim goes stale, and hands a claimed one to be persisted', async () => {
    const releases: Array<ReturnType<typeof vi.fn>> = [];
    vi.mocked(buildSealedEnvelope).mockImplementation(async (args) => {
      const release = vi.fn();
      releases.push(release);
      const build = await fakeBuild(args);
      if (releases.length === 1) await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
      return { ...build, release };
    });

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    expect(releases).toHaveLength(2);
    // The stale build was dropped, and gave its room back then.
    expect(releases[0]).toHaveBeenCalledTimes(1);
    // The claimed one went to be persisted, which gives it back (seal.ts).
    expect(releases[1]).not.toHaveBeenCalled();
    expect(vi.mocked(persistSealedEnvelope).mock.calls[0]![0].release).toBe(releases[1]);
  });

  it('completes despite events appended throughout: the last attempt builds behind the seal fence', async () => {
    const appends: Promise<void>[] = [];
    vi.mocked(buildSealedEnvelope).mockImplementation(async (args) => {
      const build = await fakeBuild(args);
      // A member keeps appending (audit.json views, comments) during every build.
      appends.push(recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      return build;
    });

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });
    await Promise.all(appends);

    expect(buildSealedEnvelope).toHaveBeenCalledTimes(3);
    // The first two builds went stale; the third's append waited for the claim.
    expect(types()).toEqual([
      'recipient.signed', 'comment.added', 'comment.added', 'envelope.completed', 'comment.added',
    ]);
    const persisted = vi.mocked(persistSealedEnvelope).mock.calls[0]![0];
    expect(persisted.completionEvent!.prevHash).toBe(db.state.audit[2]!.eventHash);
    expect(db.state.audit[3]!.eventHash).toBe(persisted.completionEvent!.eventHash);
    expect(db.state.envelope.status).toBe('COMPLETED');
    // Timestamped once the fence was up, before the build began.
    expect(db.state.envelope.completedAt).toEqual(persisted.completionEvent!.createdAt);
    const fencedBuildArgs = vi.mocked(buildSealedEnvelope).mock.calls[2]![0];
    expect(fencedBuildArgs.completion!.completedAt).toEqual(persisted.completionEvent!.createdAt);
    expect(db.state.envelope.sealFenceUntil ?? null).toBeNull();
  });

  it('never builds inside a transaction or with the audit chain locked', async () => {
    const during: Array<{ openTransactions: number; chainLocked: boolean }> = [];
    const appends: Promise<void>[] = [];
    vi.mocked(buildSealedEnvelope).mockImplementation(async (args) => {
      during.push({ openTransactions: db.openTransactions, chainLocked: db.chainLock.owner !== null });
      const build = await fakeBuild(args);
      appends.push(recordEnvelopeEvent({
        envelopeId: 'env1', type: 'envelope.downloaded', actorUserId: 'u1',
        data: { itemId: `item${appends.length}`, variant: 'canonical' },
      }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      during.push({ openTransactions: db.openTransactions, chainLocked: db.chainLock.owner !== null });
      return build;
    });

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });
    await Promise.all(appends);

    // All three attempts, the fenced one included.
    expect(during).toHaveLength(6);
    expect(during.every((d) => d.openTransactions === 0 && !d.chainLocked)).toBe(true);
  });

  it('converges under a continuous stream of appends, which resume once the claim commits', async () => {
    let completing = true;
    let appended = 0;
    // An API client downloading document after document for the whole
    // completion (a repeat of one download within the hour is not an event).
    const stream = (async () => {
      while (completing) {
        await recordEnvelopeEvent({
          envelopeId: 'env1', type: 'envelope.downloaded', actorUserId: 'u1',
          data: { itemId: `item${appended}`, variant: 'canonical' },
        });
        appended++;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    })();
    vi.mocked(buildSealedEnvelope).mockImplementation(async (args) => {
      const build = await fakeBuild(args);
      // Each build takes a while; the stream keeps appending meanwhile, unless fenced.
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 1));
      return build;
    });

    const result = await completeRecipientSigning(submit());
    const atCompletion = appended;
    // Appends carry on after the claim (to a COMPLETED envelope).
    while (appended < atCompletion + 2) await new Promise((resolve) => setTimeout(resolve, 1));
    completing = false;
    await stream;

    expect(result).toEqual({ envelopeStatus: 'COMPLETED' });
    expect(buildSealedEnvelope).toHaveBeenCalledTimes(3);
    const persisted = vi.mocked(persistSealedEnvelope).mock.calls[0]![0];
    const at = db.state.audit.findIndex((e) => e.type === 'envelope.completed');
    expect(db.state.audit[at]!.eventHash).toBe(persisted.completionEvent!.eventHash);
    expect(persisted.completionEvent!.prevHash).toBe(db.state.audit[at - 1]!.eventHash);
    expect(db.state.audit.slice(at + 1).length).toBeGreaterThanOrEqual(2);
    // One unbroken chain.
    db.state.audit.forEach((e, i) => {
      if (i > 0) expect(e.prevHash).toBe(db.state.audit[i - 1]!.eventHash);
    });
  });

  it('lifts the seal fence when the fenced build fails, so appends resume', async () => {
    vi.mocked(buildSealedEnvelope)
      .mockImplementationOnce(async (args) => {
        const build = await fakeBuild(args);
        await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
        return build;
      })
      .mockImplementationOnce(async (args) => {
        const build = await fakeBuild(args);
        await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
        return build;
      })
      .mockImplementationOnce(async () => {
        expect(db.state.envelope.sealFenceUntil).toBeTruthy();
        throw tooComplex();
      });

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(db.state.envelope.sealFenceUntil).toBeNull();
    await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
    expect(types().slice(-2)).toEqual(['envelope.seal_failed', 'comment.added']);
  });

  it('gives up after a bounded number of rebuilds when the recipients keep changing', async () => {
    vi.mocked(buildSealedEnvelope).mockImplementation(async (args) => {
      const build = await fakeBuild(args);
      // The manifest never matches the recipients the claim reads.
      return { ...build, recipients: [...build.recipients, { ...build.recipients[0]!, id: 'gone' }] };
    });

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(buildSealedEnvelope).toHaveBeenCalledTimes(3);
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(types()).not.toContain('envelope.completed');
    expect(db.state.audit.at(-1)).toMatchObject({ type: 'envelope.seal_failed', data: { stage: 'claim', reason: 'error' } });
  });

  it('records a build failure in the fenced attempt as a build failure', async () => {
    vi.mocked(buildSealedEnvelope)
      .mockImplementationOnce(async (args) => {
        const build = await fakeBuild(args);
        await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
        return build;
      })
      .mockImplementationOnce(async (args) => {
        const build = await fakeBuild(args);
        await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
        return build;
      })
      .mockRejectedValueOnce(tooComplex());

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.envelope.completedAt ?? null).toBeNull();
    expect(db.state.audit.at(-1)).toMatchObject({ type: 'envelope.seal_failed', data: { stage: 'build' } });
  });

  it('keeps the envelope open and the signature committed when the seal cannot be built', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(tooComplex());

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(row().signingStatus).toBe('SIGNED');
    expect(db.state.signatures).toHaveLength(1);
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(persistSealedEnvelope).not.toHaveBeenCalled();
    expect(types()).not.toContain('envelope.completed');
    expect(db.sendMail).not.toHaveBeenCalled();
    const failure = db.state.audit.find((e) => e.type === 'envelope.seal_failed');
    expect(failure?.data).toMatchObject({ stage: 'build', reason: 'pdf_too_complex', limit: 'pages' });
  });

  it('does not record a raw internal error message in the audit chain', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new Error('ENOENT: /data/uploads/org1/abc.pdf'));

    await completeRecipientSigning(submit());

    const failure = db.state.audit.find((e) => e.type === 'envelope.seal_failed');
    expect(failure?.data).toEqual({ stage: 'build', reason: 'error' });
  });

  it('a seal waiting on the check of a stored copy tells the sender which document and when, not to try again in a minute', async () => {
    const retryAt = Date.now() + 5 * 60_000 - 5_000;
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new CanonicalCheckDeferredError('timeout', retryAt, 'Terms.pdf'));
    const waiting = '"Terms.pdf" was prepared by an earlier version of DocuRidge, and the check of its stored copy could not be completed. It can be checked again in about 5 minutes.';

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    // Retryable, as the worker failure it stands for is.
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.audit.at(-1)).toMatchObject({
      type: 'envelope.seal_failed',
      data: { stage: 'build', reason: 'worker_timeout', checkDeferredUntil: new Date(retryAt).toISOString(), message: waiting },
    });
    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).rejects.toThrow(
      `The final document could not be sealed yet: ${waiting} Retry sealing then; if it keeps failing, contact your administrator.`,
    );
  });

  it('a busy PDF worker leaves the envelope retryable', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new PdfWorkerError('busy'));

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(row().signingStatus).toBe('SIGNED');
    expect(db.state.signatures).toHaveLength(1);
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(persistSealedEnvelope).not.toHaveBeenCalled();
    expect(db.state.audit.at(-1)).toMatchObject({ type: 'envelope.seal_failed', data: { stage: 'build' } });
    expect(db.state.audit.at(-1)!.data).toEqual({ stage: 'build', reason: 'worker_busy' });
  });

  it('tries a busy completion again by itself, without anyone pressing Retry sealing, and emails once', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValueOnce(new PdfWorkerError('busy'));

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });
    expect(busySealRetriesPending()).toEqual(['env1']);
    expect(db.sendMail).not.toHaveBeenCalled();

    await runBusySealRetriesNow();

    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(persistSealedEnvelope).toHaveBeenCalledTimes(1);
    expect(db.state.sealed).toBeTruthy();
    expect(types().filter((t) => t === 'envelope.completed')).toHaveLength(1);
    expect(db.sendMail).toHaveBeenCalledTimes(1);
    expect(busySealRetriesPending()).toEqual([]);
  });

  it('does not try again for a failure a retry by itself cannot cure, or once the envelope is closed', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValueOnce(new PdfComplexityError('pages', 'PDF has more than 2000 pages'));
    await completeRecipientSigning(submit());
    expect(busySealRetriesPending()).toEqual([]);
  });

  it('a try that finds the envelope voided meanwhile builds nothing', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValueOnce(new PdfWorkerError('busy'));
    await completeRecipientSigning(submit());
    db.state.envelope.status = 'VOIDED';
    vi.mocked(buildSealedEnvelope).mockClear();
    await runBusySealRetriesNow();
    expect(buildSealedEnvelope).not.toHaveBeenCalled();
  });

  it('records a busy or timed-out worker in the fenced attempt as a build failure', async () => {
    const stale = async (args?: Parameters<typeof buildSealedEnvelope>[0]) => {
      const build = await fakeBuild(args);
      await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
      return build;
    };
    vi.mocked(buildSealedEnvelope)
      .mockImplementationOnce(stale)
      .mockImplementationOnce(stale)
      .mockRejectedValueOnce(new PdfWorkerError('busy'));

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(buildSealedEnvelope).toHaveBeenCalledTimes(3);
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.envelope.completedAt ?? null).toBeNull();
    expect(types()).not.toContain('envelope.completed');
    expect(db.state.audit.at(-1)!.data).toEqual({ stage: 'build', reason: 'worker_busy' });
  });

  it('gives the fenced build worker limits that run out well before its fence does', async () => {
    const stale = async (args?: Parameters<typeof buildSealedEnvelope>[0]) => {
      const build = await fakeBuild(args);
      await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
      return build;
    };
    vi.mocked(buildSealedEnvelope).mockImplementationOnce(stale).mockImplementationOnce(stale);

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    const calls = vi.mocked(buildSealedEnvelope).mock.calls.map((c) => c[0]);
    // Unfenced builds use the configured defaults.
    expect(calls[0]!.worker).toBeUndefined();
    expect(calls[1]!.worker).toBeUndefined();
    // The fenced one must fail as a build failure before its fence expires.
    const { timeoutMs, queueMs } = calls[2]!.worker!;
    expect(timeoutMs! + queueMs!).toBeLessThanOrEqual(50_000);
    // The fence's lease covers that, the build's own reads and the claim
    // (15 s each), with margin; appends wait longer than any lease.
    const lease = Number.parseInt(db.fenceLeases[0]!, 10);
    expect(db.fenceLeases).toEqual([`${SEAL_FENCE_LEASE_MS} milliseconds`]);
    expect(lease).toBeGreaterThanOrEqual((timeoutMs! + queueMs! + 15_000 + 15_000) * 1.25);
    expect(lease).toBeLessThanOrEqual(MAX_SEAL_FENCE_MS);
    expect(SEAL_FENCE_WAIT_MS).toBeGreaterThanOrEqual(MAX_SEAL_FENCE_MS + 5_000);
  });

  it('records its own seal failure past its own fence, even when lifting the fence failed', async () => {
    db.failFenceLower = true;
    const stale = async (args?: Parameters<typeof buildSealedEnvelope>[0]) => {
      const build = await fakeBuild(args);
      await recordEnvelopeEvent({ envelopeId: 'env1', type: 'comment.added', actorUserId: 'u1' });
      return build;
    };
    vi.mocked(buildSealedEnvelope)
      .mockImplementationOnce(stale)
      .mockImplementationOnce(stale)
      .mockRejectedValueOnce(tooComplex());

    const started = Date.now();
    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    // No wait behind its own fence (that would take the whole lease).
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(db.state.envelope.sealFenceUntil).toBe('up');
    expect(db.state.audit.at(-1)).toMatchObject({ type: 'envelope.seal_failed', data: { stage: 'build' } });
  });

  it('records fixed text for a limit, never the error message (which may come from the worker)', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(
      new PdfComplexityError('pages', 'PDF has more than 9 pages <script>forged by the child</script>'),
    );

    await completeRecipientSigning(submit());

    const failure = db.state.audit.find((e) => e.type === 'envelope.seal_failed');
    expect(failure?.data).toEqual({
      stage: 'build', reason: 'pdf_too_complex', limit: 'pages',
      message: 'PDF has more than 2000 pages',
    });
  });

  it('records fixed text for a decode limit', async () => {
    // As revived from a worker: limitBytes and message are the child's.
    const err = new PdfDecodeLimitError('stream', 64);
    err.message = 'forged by the child';
    vi.mocked(buildSealedEnvelope).mockRejectedValue(err);

    await completeRecipientSigning(submit());

    const failure = db.state.audit.find((e) => e.type === 'envelope.seal_failed');
    expect(failure?.data).toEqual({
      stage: 'build', reason: 'pdf_decode_limit', limit: 'stream',
      message: `PDF stream decodes past the ${getPdfDecodeLimits().maxStreamBytes}-byte per-stream limit`,
    });
  });

  it('discards the build when the claim loses', async () => {
    db.onNextCommit = async () => {
      db.onNextTransaction = () => voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason: 'withdrawn' });
    };

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'IN_PROGRESS' });

    expect(buildSealedEnvelope).toHaveBeenCalledTimes(1);
    expect(persistSealedEnvelope).not.toHaveBeenCalled();
    expect(db.state.envelope.status).toBe('VOIDED');
    expect(types()).not.toContain('envelope.completed');
  });

  it('rebuilds when a recipient was added between the build and the claim', async () => {
    vi.mocked(buildSealedEnvelope).mockImplementationOnce(async (args) => {
      const build = await fakeBuild(args);
      // A sender correction adds a CC after the build read the recipients.
      db.state.recipients.set('cc1', {
        id: 'cc1', envelopeId: 'env1', email: 'cc@example.com', name: 'Cee', recipientRole: 'CC',
        signingStatus: 'NOT_SIGNED', signingOrder: 9, tokenJti: null, currentTokenExpiresAt: null,
        consentGivenAt: null, sendStatus: 'NOT_SENT',
      });
      return build;
    });

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    expect(buildSealedEnvelope).toHaveBeenCalledTimes(2);
    const persisted = vi.mocked(persistSealedEnvelope).mock.calls[0]![0];
    expect(persisted.recipients.map((r) => r.id).sort()).toEqual(['cc1', 'r1']);
    expect(types().filter((t) => t === 'envelope.completed')).toHaveLength(1);
  });

  it('dispatches webhooks in audit-chain order when storing the seal fails', async () => {
    vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full'));

    await completeRecipientSigning(submit());

    const dispatched = vi.mocked(dispatchWebhooks).mock.calls.map((c) => c[0].type);
    const chain = types();
    expect(chain.slice(-2)).toEqual(['envelope.completed', 'envelope.seal_failed']);
    expect(dispatched).toEqual(chain);
  });

  it('dispatches the envelope.seal_failed webhook after the events before it when a retry fails', async () => {
    vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full'));
    await completeRecipientSigning(submit());
    vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full again'));

    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).rejects.toThrow(/could not be sealed/i);

    expect(vi.mocked(dispatchWebhooks).mock.calls.map((c) => c[0].type)).toEqual(types());
  });

  it('dispatches the envelope.completed webhook only after the seal is stored', async () => {
    const webhooksAtPersist: string[] = [];
    vi.mocked(persistSealedEnvelope).mockImplementation(async () => {
      webhooksAtPersist.push(...vi.mocked(dispatchWebhooks).mock.calls.map((c) => c[0].type));
      return fakePersist();
    });

    await completeRecipientSigning(submit());

    expect(webhooksAtPersist).not.toContain('envelope.completed');
    expect(vi.mocked(dispatchWebhooks).mock.calls.map((c) => c[0].type)).toContain('envelope.completed');
  });

  it('stays COMPLETED without mail when storing the seal fails, and a retry seals it once', async () => {
    vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full'));

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'COMPLETED', sealFailed: true });

    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(db.state.sealed).toBeFalsy();
    expect(db.sendMail).not.toHaveBeenCalled();
    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data)
      .toEqual({ stage: 'persist', reason: 'error' });

    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('sealed');
    expect(db.state.sealed).toBeTruthy();
    expect(db.sendMail).toHaveBeenCalledTimes(1);

    // Once sealed, a second retry (or one racing the first) changes nothing.
    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('already_sealed');
    expect(db.sendMail).toHaveBeenCalledTimes(1);
  });

  it('sends no completion mail from an attempt that lost the race to store the seal', async () => {
    vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full'));
    await completeRecipientSigning(submit());
    vi.mocked(persistSealedEnvelope).mockResolvedValueOnce('already_sealed');

    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('already_sealed');
    expect(db.sendMail).not.toHaveBeenCalled();
  });

  it('completes an envelope whose seal failed to build once a retry can build it', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValueOnce(tooComplex());
    await completeRecipientSigning(submit());
    expect(db.state.envelope.status).toBe('IN_PROGRESS');

    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('sealed');

    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(db.state.sealed).toBeTruthy();
    expect(types().filter((t) => t === 'envelope.completed')).toHaveLength(1);
  });

  it('reports a retry whose build fails again, leaving the envelope as it was', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(tooComplex());
    await completeRecipientSigning(submit());

    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }))
      .rejects.toThrow(/could not be sealed.*more than 2000 pages/i);
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    // The same cause again within the hour: the chain already says it.
    expect(types().filter((t) => t === 'envelope.seal_failed')).toHaveLength(1);
  });

  it('records a page tree sealing cannot read as structure, and tells the sender to replace the document', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new SealedContentStructureError('Malformed page tree: child text.'));
    await completeRecipientSigning(submit());

    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build',
      reason: 'structure',
      message: "A document's page structure is malformed in a way DocuRidge cannot seal",
      verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "The final document could not be sealed: A document's page structure is malformed in a way DocuRidge cannot seal. Void the envelope, replace the document with a re-saved or printed-to-PDF copy, and send it again.",
    );
    expect((err as Error).message).not.toMatch(/try again|child text/i);
  });

  it('records a stored copy the copy checks refuse by its kind of fault, and tells the sender to upload the document again', async () => {
    // What buildSealedEnvelope throws for a copy an earlier version wrote
    // that this version's checks refuse (seal-canonical.test.ts).
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new CanonicalCopyFaultSealError('Contract.pdf', 'draws_differently'));
    await completeRecipientSigning(submit());

    const told = '"Contract.pdf" was prepared by an earlier version of DocuRidge, and its stored copy holds content that the signing page and other PDF viewers would draw differently. Upload the document again and use the new upload.';
    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build', reason: 'copy_check', fault: 'draws_differently', message: told, verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      `The final document could not be sealed: ${told} Void the envelope and send it again with the document uploaded anew.`,
    );
    // Not the advice for a malformed file: re-saving it is not what helps.
    expect((err as Error).message).not.toMatch(/page structure|re-saved|try again/i);
  });

  it('names the kind of fault the worker found in a copy, in its own words, never the worker\'s', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new SealedContentStructureError('child text', 'image_budget'));
    await completeRecipientSigning(submit());

    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build', reason: 'copy_check', fault: 'image_budget', message: "A document's stored copy holds more image data than one seal may check", verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "The final document could not be sealed: A document's stored copy holds more image data than one seal may check. Void the envelope and send it again with the document uploaded anew.",
    );
    expect((err as Error).message).not.toMatch(/child text/);
  });

  it('takes a fault it does not know for no fault at all', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new SealedContentStructureError('child text', 'something else'));
    await completeRecipientSigning(submit());
    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toMatchObject({ reason: 'structure' });
  });

  it('records a document the seal cannot take from its canonical copy as structure, naming it, keeping the signature', async () => {
    // What buildSealedEnvelope throws for a refused, missing or changed
    // canonical copy (seal-canonical.test.ts), with the document's title.
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new CanonicalSealSourceError('Contract.pdf'));

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(row().signingStatus).toBe('SIGNED');
    expect(db.state.signatures).toHaveLength(1);
    expect(persistSealedEnvelope).not.toHaveBeenCalled();
    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build',
      reason: 'structure',
      message: '"Contract.pdf" could not be prepared for sealing. Replace the document and send it again.',
      verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'The final document could not be sealed: "Contract.pdf" could not be prepared for sealing. Void the envelope, replace the document, and send it again.',
    );
    expect((err as Error).message).not.toMatch(/try again/i);
  });

  it('records a canonical copy that could not be read this time as a storage fault, with no verdict, and says to try again', async () => {
    // What buildSealedEnvelope throws when the copy's file cannot be read or
    // written (EIO, a volume not mounted, a full disk): nothing was judged.
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new CanonicalSealSourceError('Contract.pdf', 'unavailable'));

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build',
      reason: 'storage',
      message: '"Contract.pdf" could not be read from storage. Try again; if it keeps failing, contact your administrator.',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'The final document could not be sealed: "Contract.pdf" could not be read from storage. Try again; if it keeps failing, contact your administrator.',
    );
    expect((err as Error).message).not.toMatch(/void|replace|clone/i);
  });

  it('records no verdict for a failure that judged nothing stored (busy, timeout, a budget, an unknown error)', async () => {
    for (const err of [
      new PdfComplexityError('seal_image_pixels', 'child text'),
      new Error('ENOSPC: no space left on device'),
    ]) {
      db.state.audit.length = 0;
      vi.mocked(buildSealedEnvelope).mockRejectedValue(err);
      await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch(() => undefined);
      await completeRecipientSigning(submit()).catch(() => undefined);
      const failed = db.state.audit.filter((e) => e.type === 'envelope.seal_failed');
      for (const e of failed) expect(e.data).not.toHaveProperty('verdict');
    }
  });

  it('keeps the generic text for a structure error revived from the worker, even one that looks titled', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(
      new SealedContentStructureError('"Contract.pdf" could not be prepared for sealing. Replace the document and send it again.'),
    );
    await completeRecipientSigning(submit());
    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build',
      reason: 'structure',
      message: "A document's page structure is malformed in a way DocuRidge cannot seal",
      verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).not.toContain('Contract.pdf');
  });

  it('tells the sender an image-budget failure is about the images, not to re-save the PDF', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new PdfComplexityError('seal_image_pixels', 'child text'));
    await completeRecipientSigning(submit());

    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toMatchObject({
      stage: 'build', limit: 'seal_image_pixels', message: "The envelope's images together declare more than 112000000 pixels",
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/could not be sealed: The envelope's images together declare more than 112000000 pixels\. The signature, drawing and stamp images are too large together/);
    expect((err as Error).message).not.toMatch(/re-saved|printed-to-PDF|child text/i);
  });

  it('records a stored image the seal cannot embed by name, and tells the sender to void and send a clone', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new PdfComplexityError('seal_image_unreadable', 'child text'));
    await completeRecipientSigning(submit());

    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build',
      reason: 'pdf_too_complex',
      limit: 'seal_image_unreadable',
      message: 'A signature, drawing or stamp image stored on this envelope is damaged or in a form the sealed document cannot show',
      verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'The final document could not be sealed: A signature, drawing or stamp image stored on this envelope is damaged or in a form the sealed document cannot show. Retrying will not help. Void the envelope, clone it and send the copy, so the image is drawn or uploaded again.',
    );
    expect((err as Error).message).not.toMatch(/try again in a minute|administrator|child text/i);
  });

  it('SECURITY: records a seal refused because stored rows no longer match the chain as a verdict on what is stored, in fixed text', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new SealBindingError('recipient', { recipientId: 'r1', differs: ['fields or signature'] }));
    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    // Nothing was claimed or stored: the envelope is not completed on changed rows.
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.sealed).toBeNull();
    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toEqual({
      stage: 'build',
      reason: 'binding',
      subject: 'recipient',
      message: "what this envelope stores is not what its audit trail recorded when it was sent and signed (a signer's entries, signature, name or email, a recipient, a field, or a document)",
      verdict: 'stored',
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "The final document could not be sealed: what this envelope stores is not what its audit trail recorded when it was sent and signed (a signer's entries, signature, name or email, a recipient, a field, or a document). Nothing was signed, and retrying will not help. Contact your administrator: the stored record has to be examined before this envelope is used.",
    );
    expect((err as Error).message).not.toMatch(/try again in a minute|r1/i);
  });

  it('tells the sender a copy past the colour work a document may take is that, and names no setting', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new PdfComplexityError('colour_work', 'child text'));
    await completeRecipientSigning(submit());

    expect(db.state.audit.find((e) => e.type === 'envelope.seal_failed')?.data).toMatchObject({
      stage: 'build', limit: 'colour_work', message: "A document's colour spaces and functions take more work to check than one document may",
    });
    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "The final document could not be sealed: A document's colour spaces and functions take more work to check than one document may. Void the envelope and send it again with a re-saved or printed-to-PDF copy of the document.",
    );
    expect((err as Error).message).not.toMatch(/objects|administrator|child text/i);
  });

  it('refuses a retry from a sender who does not own the envelope', async () => {
    vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full'));
    await completeRecipientSigning(submit());

    await expect(retryEnvelopeSealing({
      ctx: { userId: 'someone-else', orgId: 'org1', role: 'SENDER' }, envelopeId: 'env1',
    })).rejects.toThrow();
    expect(db.state.sealed).toBeFalsy();
  });

  it('refuses a retry while a recipient is still pending', async () => {
    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }))
      .rejects.toThrow(/not waiting to be sealed/i);
    expect(buildSealedEnvelope).not.toHaveBeenCalled();
  });
});

describe('a recipient attachment is recorded only for the link that is still current', () => {
  const staged = () => ({
    relativePath: 'org1/abc.pdf', sizeBytes: 3, sha256: 'ab'.repeat(32), mimeType: 'application/pdf',
    filename: 'proof.pdf', commit: vi.fn(async () => undefined), discard: vi.fn(async () => undefined),
  });
  const attach = (file: ReturnType<typeof staged>, jti = originalJti) => attachRecipientFile({
    envelopeId: 'env1', recipientId: 'r1', jti, fieldId: 'fa', file,
  });
  const attachments = () => db.state.attachments ?? new Map();

  beforeEach(() => {
    db.state.fields.push({
      id: 'fa', envelopeId: 'env1', recipientId: 'r1', type: 'ATTACHMENT', required: false,
      value: null, defaultValue: null, meta: null,
    });
    // A second pending signer keeps the envelope open after r1 signs.
    db.state.recipients.set('r2', {
      id: 'r2', envelopeId: 'env1', email: 'carol@example.com', name: 'Carol',
      recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED', signingOrder: 2,
      tokenJti: 'carol-jti', currentTokenExpiresAt: null, consentGivenAt: new Date(), sendStatus: 'SENT',
    });
  });

  it('records the attachment and moves the file into place for the current link', async () => {
    const file = staged();

    await expect(attach(file)).resolves.toBe(true);

    expect(file.commit).toHaveBeenCalledTimes(1);
    expect(attachments().get('fa')).toMatchObject({ recipientId: 'r1', storagePath: 'org1/abc.pdf', filename: 'proof.pdf' });
  });

  it('refuses an upload that finishes after the link was reassigned', async () => {
    const file = staged();
    db.onNextTransaction = () => reassignRecipient(reassign);

    await expect(attach(file)).resolves.toBe(false);

    expect(file.commit).not.toHaveBeenCalled();
    expect(attachments().size).toBe(0);
  });

  it('refuses an upload from a superseded link', async () => {
    const file = staged();
    await expect(attach(file, 'older-jti')).resolves.toBe(false);
    expect(attachments().size).toBe(0);
  });

  it('refuses an upload that finishes after the recipient signed', async () => {
    const file = staged();
    db.onNextTransaction = () => completeRecipientSigning({
      envelopeId: 'env1', recipientId: 'r1', jti: originalJti, ipAddress: '203.0.113.9', userAgent: 'vitest',
      fieldValues: {}, typedSignature: 'Alice',
    });

    await expect(attach(file)).resolves.toBe(false);

    expect(row().signingStatus).toBe('SIGNED');
    expect(attachments().size).toBe(0);
  });

  it('refuses an upload once another signer declined the envelope', async () => {
    const file = staged();
    db.onNextTransaction = () => declineEnvelope({
      envelopeId: 'env1', recipientId: 'r2', jti: 'carol-jti', reason: 'no', ipAddress: '203.0.113.9', userAgent: 'vitest',
    });

    await expect(attach(file)).resolves.toBe(false);

    expect(attachments().size).toBe(0);
  });

  it('refuses a field that is not this recipient\'s attachment field', async () => {
    const file = staged();
    await expect(attachRecipientFile({
      envelopeId: 'env1', recipientId: 'r1', jti: originalJti, fieldId: 'f-other', file,
    })).resolves.toBe(false);
    expect(file.commit).not.toHaveBeenCalled();
  });

  const uploads = () => db.state.audit.filter((e) => e.type === 'recipient.attachment_uploaded');

  it('appends recipient.attachment_uploaded to the chain with the stored file\'s identity', async () => {
    const before = db.state.audit.length;
    await expect(attachRecipientFile({
      envelopeId: 'env1', recipientId: 'r1', jti: originalJti, fieldId: 'fa', file: staged(),
      ipAddress: '203.0.113.9', userAgent: 'vitest',
    })).resolves.toBe(true);

    expect(uploads()).toHaveLength(1);
    expect(uploads()[0]).toMatchObject({
      envelopeId: 'env1', actorRecipientId: 'r1', ipAddress: '203.0.113.9', userAgent: 'vitest',
      data: { fieldId: 'fa', recipientId: 'r1', filename: 'proof.pdf', sha256: 'ab'.repeat(32), sizeBytes: 3, mimeType: 'application/pdf' },
    });
    // Chained after what was there, like every other event.
    expect(db.state.audit).toHaveLength(before + 1);
    expect(uploads()[0]!.prevHash).toBe(db.state.audit[before - 1]?.eventHash ?? '0'.repeat(64));
  });

  it('records a replacement upload as a second event; the chain keeps both', async () => {
    await attach(staged());
    const second = { ...staged(), filename: 'proof-v2.pdf', sha256: 'cd'.repeat(32), sizeBytes: 9 };
    await expect(attach(second)).resolves.toBe(true);

    expect(uploads().map((e) => (e.data as { filename: string; sha256: string }).filename)).toEqual(['proof.pdf', 'proof-v2.pdf']);
    expect((uploads()[1]!.data as { sha256: string }).sha256).toBe('cd'.repeat(32));
    expect(attachments().get('fa')).toMatchObject({ filename: 'proof-v2.pdf', sha256: 'cd'.repeat(32) });
  });

  it('leaves no event, no attachment row and no moved file when the transaction fails', async () => {
    const file = staged();
    db.failAuditInsert = true;

    await expect(attach(file)).rejects.toThrow('audit insert failed');

    expect(uploads()).toHaveLength(0);
    expect(attachments().size).toBe(0);
    expect(file.commit).not.toHaveBeenCalled();
  });

  it('records no event for a refused upload', async () => {
    await expect(attach(staged(), 'older-jti')).resolves.toBe(false);
    expect(uploads()).toHaveLength(0);
  });

  describe('SECURITY: a file stays with the person who attached it when the row changes hands', () => {
    const required = () => { db.state.fields.find((f) => f.id === 'fa')!.required = true; };
    const sign = (jti: string) => completeRecipientSigning({
      envelopeId: 'env1', recipientId: 'r1', jti, ipAddress: '203.0.113.9', userAgent: 'vitest', fieldValues: {}, typedSignature: 'Signer',
    });
    const replaceBySender = () => rebindRecipient({
      recipientId: 'r1', from: { email: 'alice@example.com' }, to: { email: 'bea@example.com', name: 'Bea' },
      event: {
        envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r1',
        data: { operation: 'replaceRecipient', recipientId: 'r1', from: { name: 'Alice', email: 'alice@example.com' }, to: { name: 'Bea', email: 'bea@example.com' } },
      },
      invite: { envelopeId: 'env1', orgId: 'org1', senderName: 'Sender', documentTitle: 'Contract' },
    });
    const bound = () => readSigningBinding(db.state.audit.filter((e) => e.type === 'recipient.signed').at(-1)!.data);

    it('the upload event names the holder who supplied the file', async () => {
      await attach(staged());
      expect(uploads()[0]).toMatchObject({ actorRecipientId: 'r1', actorEmail: 'alice@example.com', actorName: 'Alice' });
    });

    it.each([
      ['the holder reassigns the row', () => reassignRecipient(reassign)],
      ['the sender replaces the recipient', replaceBySender],
    ])('when %s, the previous holder\'s file is removed in the same commit, its storage released, and the new holder must attach their own', async (_how, rebind) => {
      required();
      await attach(staged());
      await rebind();

      expect(attachments().size).toBe(0);
      expect(db.removeAttachmentFile).toHaveBeenCalledWith('org1/abc.pdf');
      const handedOver = db.state.audit.filter((e) => e.type === 'recipient.reassigned' || e.type === 'envelope.corrected').at(-1)!;
      expect(handedOver.data).toMatchObject({ attachmentsRemoved: 1 });
      // The required field is not satisfied by the earlier holder's file.
      await expect(sign(row().tokenJti as string)).rejects.toThrow('Required attachment not uploaded');
      expect(row().signingStatus).toBe('NOT_SIGNED');

      // Their own upload is theirs, and is what their signing binds.
      const own = { ...staged(), relativePath: 'org1/own.pdf', filename: 'mine.pdf', sha256: 'ee'.repeat(32) };
      await expect(attach(own, row().tokenJti as string)).resolves.toBe(true);
      expect(uploads().at(-1)).toMatchObject({ actorEmail: row().email, actorName: row().name });
      await sign(row().tokenJti as string);
      expect(row().signingStatus).toBe('SIGNED');
      expect(bound()).not.toBeNull();
    });

    it('a change of hands with no attachment removes nothing and says nothing of it', async () => {
      await reassignRecipient(reassign);
      expect(db.state.audit.find((e) => e.type === 'recipient.reassigned')!.data).not.toHaveProperty('attachmentsRemoved');
      expect(db.removeAttachmentFile).not.toHaveBeenCalled();
    });

    describe('on an envelope open before this change, where the earlier holder\'s file is still on the row', () => {
      // As the code before this change left it: the upload, then the change of hands, the attachment row kept.
      const inheritedFile = async () => {
        await attach(staged());
        db.state.attachments = new Map(db.state.attachments);
        const kept = new Map(db.state.attachments);
        await reassignRecipient(reassign);
        db.state.attachments = kept;
        expect(attachments().get('fa')).toMatchObject({ sha256: 'ab'.repeat(32) });
      };

      it('a required field is not satisfied by it: the signing is refused', async () => {
        required();
        await inheritedFile();
        await expect(sign(row().tokenJti as string)).rejects.toThrow('Required attachment not uploaded');
        expect(row().signingStatus).toBe('NOT_SIGNED');
        expect(attachments().size).toBe(1);
      });

      it('an optional field\'s file is removed with the signing, so neither the binding nor the seal lists it as the signer\'s', async () => {
        await inheritedFile();
        await sign(row().tokenJti as string);
        expect(row().signingStatus).toBe('SIGNED');
        expect(attachments().size).toBe(0);
        expect(db.removeAttachmentFile).toHaveBeenCalledWith('org1/abc.pdf');
        // The binding is of the rows without it: the seal's check passes on them.
        const fa = db.state.fields.find((f) => f.id === 'fa')!;
        expect(bound()).toEqual(readSigningBinding({ bound: signingBinding({
          name: row().name, email: row().email, signedAt: (row() as RecipientRow & { signedAt: Date }).signedAt,
          fields: [stampedField({ envelopeItemId: 'item1', page: 1, x: 0, y: 0, w: 0, h: 0, ...fa, attachment: null } as never)],
          signatures: db.state.signatures.filter((x) => x.recipientId === 'r1') as never,
          // And the field was shown to them.
          shown: ['fa'],
        }) }));
      });

      it('control: a holder\'s own upload, with no change of hands, still counts for a required field', async () => {
        required();
        await attach(staged());
        await sign(originalJti);
        expect(row().signingStatus).toBe('SIGNED');
        expect(attachments().get('fa')).toMatchObject({ sha256: 'ab'.repeat(32) });
      });
    });
  });

  describe('a superseded file is deleted once no attachment row references it', () => {
    const file = (name: string) =>({ ...staged(), relativePath: `org1/${name}.pdf`, sha256: name.repeat(32) });
    const attachTo = (fieldId: string, f: ReturnType<typeof staged>) => attachRecipientFile({
      envelopeId: 'env1', recipientId: 'r1', jti: originalJti, fieldId, file: f,
    });

    beforeEach(() => {
      db.state.fields.push({
        id: 'fb', envelopeId: 'env1', recipientId: 'r1', type: 'ATTACHMENT', required: false,
        value: null, defaultValue: null, meta: null,
      });
    });

    it('deletes the replaced file after the replacement commits, under its path lock', async () => {
      await attach(file('ab'));
      let rowAtRemoval: unknown;
      db.removeAttachmentFile.mockImplementation(async () => {
        rowAtRemoval = attachments().get('fa')?.storagePath;
      });

      await expect(attach(file('cd'))).resolves.toBe(true);

      expect(db.removeAttachmentFile.mock.calls).toEqual([['org1/ab.pdf']]);
      // Only once the row pointing at the new file was committed.
      expect(rowAtRemoval).toBe('org1/cd.pdf');
      // Each upload locked its own path before moving the file in; the
      // cleanup locked the old path before counting its references.
      expect(db.pathLockLog).toEqual(['org1/ab.pdf', 'org1/cd.pdf', 'org1/ab.pdf']);
    });

    it('keeps a replaced file that another field\'s attachment still references (content-addressed)', async () => {
      await attachTo('fb', file('ab'));
      await attach(file('ab'));

      await attach(file('cd'));

      expect(db.removeAttachmentFile).not.toHaveBeenCalled();
      expect(attachments().get('fb')).toMatchObject({ storagePath: 'org1/ab.pdf' });
    });

    it('deletes nothing when the replacement has the same path (same bytes)', async () => {
      await attach(file('ab'));
      await expect(attach(file('ab'))).resolves.toBe(true);

      expect(db.removeAttachmentFile).not.toHaveBeenCalled();
      expect(uploads()).toHaveLength(2);
    });

    it('keeps the file when an upload of the same bytes commits before the cleanup runs', async () => {
      await attach(file('ab'));
      // Lands between the replacement's commit and its cleanup.
      db.onNextCommit = () => attachTo('fb', file('ab'));

      await attach(file('cd'));

      expect(db.removeAttachmentFile).not.toHaveBeenCalled();
      expect(attachments().get('fb')).toMatchObject({ storagePath: 'org1/ab.pdf' });
    });

    it('makes an upload of the same bytes wait for a cleanup holding the path, then move its file in', async () => {
      await attach(file('ab'));
      const sameBytes = file('ab');
      let concurrent: Promise<boolean> | undefined;
      let movedDuringRemoval = -1;
      db.removeAttachmentFile.mockImplementation(async () => {
        concurrent = attachTo('fb', sameBytes);
        await new Promise((resolve) => setTimeout(resolve, 20));
        movedDuringRemoval = sameBytes.commit.mock.calls.length;
      });

      await attach(file('cd'));
      await expect(concurrent).resolves.toBe(true);

      // The file was gone before the concurrent upload looked for it, so its
      // own commit (which re-creates it) ran only after the delete.
      expect(movedDuringRemoval).toBe(0);
      expect(sameBytes.commit).toHaveBeenCalledTimes(1);
      expect(attachments().get('fb')).toMatchObject({ storagePath: 'org1/ab.pdf' });
    });

    it('still reports the upload as recorded when deleting the old file fails', async () => {
      await attach(file('ab'));
      db.removeAttachmentFile.mockRejectedValue(new Error('EACCES'));

      await expect(attach(file('cd'))).resolves.toBe(true);

      expect(attachments().get('fa')).toMatchObject({ storagePath: 'org1/cd.pdf' });
    });

    it('deletes nothing for a refused upload', async () => {
      await attach(file('ab'));
      await expect(attach(file('cd'), 'older-jti')).resolves.toBe(false);
      expect(db.removeAttachmentFile).not.toHaveBeenCalled();
    });
  });

  describe('uploads per field are capped (ATTACHMENT_MAX_UPLOADS_PER_FIELD)', () => {
    beforeEach(() => {
      db.state.fields.push({
        id: 'fb', envelopeId: 'env1', recipientId: 'r1', type: 'ATTACHMENT', required: false,
        value: null, defaultValue: null, meta: null,
      });
    });

    it('SECURITY: refuses the upload after the tenth for one field by default, writing nothing', async () => {
      for (let i = 0; i < 10; i++) await expect(attach(staged())).resolves.toBe(true);
      const refused = staged();
      db.state.envelope.updatedAt = new Date(0);
      const before = structuredClone({ envelope: db.state.envelope, recipient: row() });

      const err = await attach(refused).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(AttachmentValidationError);
      expect(err).toMatchObject({ code: 'too_many_uploads', message: expect.stringMatching(/at most 10 uploads/) });
      expect(uploads()).toHaveLength(10);
      expect(refused.commit).not.toHaveBeenCalled();
      // Not even the envelope's updatedAt, which an accepted upload bumps.
      expect({ envelope: db.state.envelope, recipient: row() }).toEqual(before);
    });

    it('honours ATTACHMENT_MAX_UPLOADS_PER_FIELD, per field, and keeps the last accepted file', async () => {
      vi.stubEnv('ATTACHMENT_MAX_UPLOADS_PER_FIELD', '2');
      try {
        await attach(staged());
        await attach({ ...staged(), relativePath: 'org1/second.pdf' });
        await expect(attach({ ...staged(), relativePath: 'org1/third.pdf' })).rejects.toThrow(/at most 2 uploads/);

        expect(attachments().get('fa')).toMatchObject({ storagePath: 'org1/second.pdf' });
        // Another field of the same recipient has its own count.
        await expect(attachRecipientFile({
          envelopeId: 'env1', recipientId: 'r1', jti: originalJti, fieldId: 'fb', file: staged(),
        })).resolves.toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    const fillToCap = async () => {
      await attach(staged());
      await attach(staged());
      await expect(attach(staged())).rejects.toThrow(/at most 2 uploads/);
    };
    // The jti pinned on r1 now, after a rebind minted a fresh link.
    const currentJti = () => row().tokenJti!;

    it('SECURITY: gives the person a recipient is reassigned to a count of their own', async () => {
      vi.stubEnv('ATTACHMENT_MAX_UPLOADS_PER_FIELD', '2');
      try {
        await fillToCap();
        await reassignRecipient(reassign);

        await expect(attach(staged(), currentJti())).resolves.toBe(true);
        await expect(attach(staged(), currentJti())).resolves.toBe(true);
        await expect(attach(staged(), currentJti())).rejects.toThrow(/at most 2 uploads/);
        expect(uploads()).toHaveLength(4);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('SECURITY: gives the person a sender\'s correction puts in place a count of their own', async () => {
      vi.stubEnv('ATTACHMENT_MAX_UPLOADS_PER_FIELD', '2');
      try {
        await fillToCap();
        // As correctEnvelopeAction's replaceRecipient records it.
        const from = { name: 'Alice', email: 'alice@example.com' };
        const to = { name: 'Bob', email: 'bob@example.com' };
        await rebindRecipient({
          recipientId: 'r1', from, to, data: { lastReminderSentAt: null },
          event: {
            envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r1',
            data: { operation: 'replaceRecipient', recipientId: 'r1', from, to },
          },
          invite: { envelopeId: 'env1', orgId: 'org1', senderName: 'Sender', documentTitle: 'Contract' },
        });

        await expect(attach(staged(), currentJti())).resolves.toBe(true);
        await expect(attach(staged(), currentJti())).resolves.toBe(true);
        await expect(attach(staged(), currentJti())).rejects.toThrow(/at most 2 uploads/);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('keeps counting through other corrections and through another recipient\'s reassignment', async () => {
      vi.stubEnv('ATTACHMENT_MAX_UPLOADS_PER_FIELD', '2');
      try {
        await attach(staged());
        await attach(staged());
        await recordEnvelopeEvent({
          envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1',
          data: { operation: 'updateMessage', before: null, after: 'Please sign' },
        });
        const carol = await mintFreshTokenForRecipient({ envelopeId: 'env1', recipientId: 'r2' });
        const carolJti = (db.state.recipients.get('r2') as RecipientRow).tokenJti!;
        expect(carol.token).toBeTruthy();
        await reassignRecipient({ ...reassign, recipientId: 'r2', jti: carolJti, newEmail: 'dave@example.com', newName: 'Dave' });

        await expect(attach(staged())).rejects.toThrow(/at most 2 uploads/);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});

describe('a replacement recipient does not inherit the previous holder\'s access-code lockout', () => {
  const lockedOut = () => Object.assign(row() as unknown as Record<string, unknown>, {
    accessCodeFailedAttempts: 4,
    accessCodeLockedUntil: new Date(Date.now() + 60 * 60_000),
    accessCodeLockouts: 3,
  });
  const lockout = () => {
    const r = row() as unknown as Record<string, unknown>;
    return {
      accessCodeFailedAttempts: r.accessCodeFailedAttempts,
      accessCodeLockedUntil: r.accessCodeLockedUntil,
      accessCodeLockouts: r.accessCodeLockouts,
    };
  };
  const cleared = { accessCodeFailedAttempts: 0, accessCodeLockedUntil: null, accessCodeLockouts: 0 };

  it('clears the lockout when the sender replaces the recipient', async () => {
    lockedOut();
    await rebindRecipient({
      recipientId: 'r1',
      from: { email: 'alice@example.com' },
      to: { email: 'bob@example.com', name: 'Bob' },
      event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: {} },
      invite: null,
    });
    expect(lockout()).toEqual(cleared);
  });

  it('clears the lockout when the recipient reassigns to someone else', async () => {
    lockedOut();
    await reassignRecipient(reassign);
    expect(row().email).toBe('mallory@example.com');
    expect(lockout()).toEqual(cleared);
  });

  it('keeps the lockout when the rebind loses its race', async () => {
    lockedOut();
    await expect(rebindRecipient({
      recipientId: 'r1',
      from: { email: 'someone-else@example.com' },
      to: { email: 'bob@example.com', name: 'Bob' },
      event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: {} },
      invite: null,
    })).rejects.toThrow(/already signed or was changed/i);
    expect(lockout()).toMatchObject({ accessCodeFailedAttempts: 4, accessCodeLockouts: 3 });
  });
});

describe('a fully signed envelope whose seal failed is never stranded', () => {
  const adminCtx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
  const submit = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti,
    ipAddress: '203.0.113.9', userAgent: 'vitest', fieldValues: {}, typedSignature: 'Alice Signer',
  });
  const types = () => db.state.audit.map((e) => e.type);

  it('does not expire it at the deadline, so a retry can still complete it', async () => {
    vi.mocked(buildSealedEnvelope).mockRejectedValueOnce(new PdfComplexityError('pages', 'PDF has more than 2000 pages'));
    await completeRecipientSigning(submit());
    expect(db.state.envelope.status).toBe('IN_PROGRESS');

    db.state.envelope.expiresAt = new Date(Date.now() - 1000);
    await expireEnvelope('env1');

    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(types()).not.toContain('envelope.expired');
    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('sealed');
    expect(db.state.envelope.status).toBe('COMPLETED');
  });

  it('still expires an envelope with a pending signer', async () => {
    db.state.envelope.expiresAt = new Date(Date.now() - 1000);
    await expireEnvelope('env1');
    expect(db.state.envelope.status).toBe('EXPIRED');
    expect(types()).toEqual(['envelope.expired']);
  });

  it('records seal_failed (stage claim) instead of throwing when the claim itself fails', async () => {
    // The transaction after the signature commit is the completion claim.
    db.onNextCommit = async () => {
      db.onNextTransaction = async () => { throw new Error('Transaction already closed: timeout'); };
    };

    await expect(completeRecipientSigning(submit()))
      .resolves.toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });

    expect(row().signingStatus).toBe('SIGNED');
    expect(db.state.envelope.status).toBe('IN_PROGRESS');
    expect(db.state.audit.at(-1)).toMatchObject({ type: 'envelope.seal_failed', data: { stage: 'claim', reason: 'error' } });
    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('sealed');
  });
});

describe('SECURITY: a signing link cannot grow the audit chain without bound', () => {
  const opened = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti, ipAddress: '198.51.100.7', userAgent: 'U'.repeat(8192),
  });
  const ofType = (type: string) => db.state.audit.filter((e) => e.type === type);

  it('records one view, however often the signing page is reloaded, and lets every reload through', async () => {
    for (let i = 0; i < 200; i++) await expect(recordRecipientOpened(opened())).resolves.toBe(true);

    const events = ofType('recipient.opened');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ seq: 1, actorRecipientId: 'r1', actorEmail: 'alice@example.com' });
    // The oversized header is cut before it is hashed and stored.
    expect(events[0]!.userAgent).toBe('U'.repeat(USER_AGENT_MAX_LENGTH));
    expect(row().tokenJti).toBe(originalJti);
  });

  it('records a later view by the same signer once an hour has passed', async () => {
    await recordRecipientOpened(opened());
    // The first view, an hour and a minute ago.
    (ofType('recipient.opened')[0] as { createdAt: Date }).createdAt = new Date(Date.now() - 61 * 60_000);

    await recordRecipientOpened(opened());

    expect(ofType('recipient.opened')).toHaveLength(2);
  });

  it('records the next holder\'s first view after a reassignment', async () => {
    for (let i = 0; i < 50; i++) await recordRecipientOpened(opened());
    await reassignRecipient(reassign);

    await expect(recordRecipientOpened({ ...opened(), jti: row().tokenJti! })).resolves.toBe(true);

    expect(db.state.audit.at(-1)).toMatchObject({ type: 'recipient.opened', actorEmail: 'mallory@example.com' });
  });

  it('records consent once per holder, and leaves the time it was given alone on a replay', async () => {
    row().consentGivenAt = null;
    const consent = () => recordConsent({ ...opened(), disclosureVersion: 'v1' });

    await expect(consent()).resolves.toBe(true);
    const givenAt = row().consentGivenAt!.getTime();
    await new Promise((resolve) => setTimeout(resolve, 5));
    for (let i = 0; i < 50; i++) await expect(consent()).resolves.toBe(true);

    expect(ofType('recipient.consent_given')).toHaveLength(1);
    expect(row().consentGivenAt!.getTime()).toBe(givenAt);
  });

  it('refuses a reassignment past the limit, leaving the recipient and its link as they were', async () => {
    const max = 5;
    for (let i = 0; i < max; i++) {
      await reassignRecipient({ ...reassign, jti: row().tokenJti!, newEmail: `m${i}@example.com` });
    }
    const before = { ...row() };

    await expect(reassignRecipient({ ...reassign, jti: before.tokenJti!, newEmail: 'one-more@example.com' }))
      .rejects.toThrow(/reassigned as often as it can be/);

    expect(row()).toEqual(before);
    expect(ofType('recipient.reassigned')).toHaveLength(max);
  });
});

describe('SECURITY: a sent envelope\'s chain cannot be pushed into the room kept for its signers', () => {
  const adminCtx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
  /** A chain at the append ceiling: one head event carrying that `seq`. */
  const fillChain = () => {
    db.state.audit.push({
      envelopeId: 'env1', seq: CHAIN_APPEND_MAX.events, type: 'envelope.corrected', eventHash: 'f'.repeat(64),
      actorUserId: 'u1', actorRecipientId: null, data: null, createdAt: new Date(Date.now() - 86_400_000),
    });
  };

  it('still sends a pending signer a new link on a full chain, a fixed number of times, then refuses before mailing', async () => {
    fillChain();
    const remind = async () => {
      // Past the one-minute throttle between reminders.
      (row() as RecipientRow & { lastReminderSentAt?: Date }).lastReminderSentAt = new Date(Date.now() - 61_000);
      return sendReminderToNextSigner({ ctx: adminCtx, envelopeId: 'env1' });
    };
    for (let i = 1; i <= MAILS_RESERVED_PER_RECIPIENT; i++) {
      const before = row().tokenJti;
      await expect(remind()).resolves.toMatchObject({ recipientId: 'r1' });
      expect(db.sendMail).toHaveBeenCalledTimes(i);
      // A new link each time: that is what a signer with a dead one needs.
      expect(row().tokenJti).not.toBe(before);
    }
    const jti = row().tokenJti;
    await expect(remind()).rejects.toThrow(/sent again as often as it can still record/);
    expect(db.sendMail).toHaveBeenCalledTimes(MAILS_RESERVED_PER_RECIPIENT);
    expect(row().tokenJti).toBe(jti);
    expect(db.state.audit.filter((e) => e.type === 'email.sent')).toHaveLength(MAILS_RESERVED_PER_RECIPIENT);
  });

  it('sends reminders without that limit on an ordinary chain', async () => {
    for (let i = 1; i <= MAILS_RESERVED_PER_RECIPIENT + 3; i++) {
      (row() as RecipientRow & { lastReminderSentAt?: Date }).lastReminderSentAt = new Date(Date.now() - 61_000);
      await sendReminderToNextSigner({ ctx: adminCtx, envelopeId: 'env1' });
    }
    expect(db.sendMail).toHaveBeenCalledTimes(MAILS_RESERVED_PER_RECIPIENT + 3);
  });

  it('lets the signer finish on a full chain: first view, consent and signature are recorded, and it seals', async () => {
    db.state.fields.push({
      id: 'f1', envelopeId: 'env1', recipientId: 'r1', type: 'SIGNATURE', required: true,
      value: null, defaultValue: null, meta: null,
    });
    row().consentGivenAt = null;
    fillChain();
    const link = { envelopeId: 'env1', recipientId: 'r1', jti: originalJti, ipAddress: '203.0.113.9', userAgent: 'vitest' };

    await expect(recordRecipientOpened(link)).resolves.toBe(true);
    await expect(recordConsent({ ...link, disclosureVersion: 'v1' })).resolves.toBe(true);
    await expect(completeRecipientSigning({ ...link, fieldValues: {}, typedSignature: 'Alice Signer' }))
      .resolves.toEqual({ envelopeStatus: 'COMPLETED' });

    expect(db.state.audit.slice(1).map((e) => e.type)).toEqual(expect.arrayContaining([
      'recipient.opened', 'recipient.consent_given', 'recipient.signed', 'envelope.completed',
    ]));
  });
});

describe('SECURITY: a chain too large to seal fails the seal before any of it is loaded', () => {
  const adminCtx = { userId: 'u1', orgId: 'org1', role: 'ADMIN' as const };
  const submit = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti,
    ipAddress: '203.0.113.9', userAgent: 'vitest', fieldValues: {}, typedSignature: 'Alice Signer',
  });
  const sealFailures = () => db.state.audit.filter((e) => e.type === 'envelope.seal_failed');
  const seal = getChainSealMax();

  beforeEach(() => {
    db.state.fields.push({
      id: 'f1', envelopeId: 'env1', recipientId: 'r1', type: 'SIGNATURE', required: true,
      value: null, defaultValue: null, meta: null,
    });
  });

  it('keeps the signature, never starts the build, and tells the sender what to do', async () => {
    // A chain grown before appends were bounded.
    db.extraChainEvents = seal.events + 1;

    const result = await completeRecipientSigning(submit());

    expect(result).toEqual({ envelopeStatus: 'IN_PROGRESS', sealFailed: true });
    expect(row().signingStatus).toBe('SIGNED');
    expect(buildSealedEnvelope).not.toHaveBeenCalled();
    expect(sealFailures()[0]?.data).toEqual({
      stage: 'build',
      reason: 'audit_chain',
      message: `The envelope's audit trail holds more than ${seal.events} events or ${seal.bytes} bytes`,
    });

    const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/could not be sealed.*audit trail holds more than.*Void the envelope, clone it and send the copy/);
    // The other way out keeps the signatures.
    expect((err as Error).message).toMatch(/raise AUDIT_CHAIN_SEAL_MAX_EVENTS and AUDIT_CHAIN_SEAL_MAX_BYTES, then retry sealing/);
    expect(buildSealedEnvelope).not.toHaveBeenCalled();
    // The sender can still void it.
    await voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason: 'audit trail too large' });
    expect(db.state.envelope.status).toBe('VOIDED');
  });

  it('seals it without new signatures once the operator raises the ceiling', async () => {
    db.extraChainEvents = seal.events + 1;
    await completeRecipientSigning(submit());
    db.env = { AUDIT_CHAIN_SEAL_MAX_EVENTS: seal.events * 2 };
    await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('sealed');
    expect(db.state.envelope.status).toBe('COMPLETED');
    expect(db.state.sealed).toBeTruthy();
  });

  it('records a repeated failure once, and a new cause at once: the last recorded failure is the current one', async () => {
    db.extraChainEvents = seal.events + 1;
    await completeRecipientSigning(submit());
    for (let i = 0; i < 40; i++) await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch(() => undefined);
    expect(sealFailures()).toHaveLength(1);

    // The cause changes: the chain is fine now, the document is not.
    db.extraChainEvents = 0;
    vi.mocked(buildSealedEnvelope).mockRejectedValue(new PdfComplexityError('pages', 'PDF has more than 2000 pages'));
    await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch(() => undefined);
    await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch(() => undefined);

    expect(sealFailures().map((e) => (e.data as { reason: string }).reason)).toEqual(['audit_chain', 'pdf_too_complex']);
    // And back again.
    db.extraChainEvents = seal.events + 1;
    await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch(() => undefined);
    expect((sealFailures().at(-1)!.data as { reason: string }).reason).toBe('audit_chain');
  });

  it('seals a chain just under the ceiling', async () => {
    db.extraChainEvents = seal.events - 10;

    await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED' });
    expect(buildSealedEnvelope).toHaveBeenCalledTimes(1);
  });

  describe('a COMPLETED envelope whose sealed copy was never stored cannot be voided, and is not told to', () => {
    beforeEach(async () => {
      vi.mocked(persistSealedEnvelope).mockRejectedValueOnce(new Error('disk full'));
      await expect(completeRecipientSigning(submit())).resolves.toEqual({ envelopeStatus: 'COMPLETED', sealFailed: true });
    });

    it('names raising the ceiling, or a clone, when its chain is too large', async () => {
      db.extraChainEvents = seal.events + 1;

      const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);

      expect((err as Error).message).toMatch(/already complete, so it cannot be voided and every signature on it is kept/);
      expect((err as Error).message).toMatch(/raise AUDIT_CHAIN_SEAL_MAX_EVENTS and AUDIT_CHAIN_SEAL_MAX_BYTES, then retry sealing; or clone the envelope/);
      expect((err as Error).message).not.toMatch(/Void the envelope/);
      await expect(voidEnvelope({ ctx: adminCtx, envelopeId: 'env1', reason: 'x' })).rejects.toThrow();

      // The path it names works: with the ceiling raised, the retry seals it.
      db.env = { AUDIT_CHAIN_SEAL_MAX_EVENTS: seal.events * 2 };
      await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).resolves.toBe('sealed');
    });

    it.each([
      ['a limit', () => new PdfComplexityError('pages', 'PDF has more than 2000 pages'), /more than 2000 pages/],
      ['a malformed document', () => new SealedContentStructureError('Malformed page tree: child text.'), /page structure is malformed/],
    ] as const)('does not say "void" for %s either', async (_what, make, cause) => {
      vi.mocked(buildSealedEnvelope).mockRejectedValue(make());

      const err = await retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' }).catch((e: unknown) => e);

      expect((err as Error).message).toMatch(cause);
      expect((err as Error).message).toMatch(/already complete, so it cannot be voided/);
      expect((err as Error).message).not.toMatch(/[Vv]oid the envelope/);
    });

    it('keeps "try again" for a failure that may pass', async () => {
      vi.mocked(buildSealedEnvelope).mockRejectedValue(new PdfWorkerError('busy'));
      await expect(retryEnvelopeSealing({ ctx: adminCtx, envelopeId: 'env1' })).rejects.toThrow(/Try again in a minute/);
    });
  });
});

describe('SECURITY: a signing commits the chain to what it stored', () => {
  const PNG = solidPng(10, 20, 30, 8).toString('base64');
  const fieldRow = (id: string, recipientId: string, type: string, over: Record<string, unknown> = {}) => ({
    id, envelopeId: 'env1', recipientId, type, envelopeItemId: 'item1', page: 1, x: 0.1, y: 0.2, w: 0.3, h: 0.05,
    required: false, value: null, defaultValue: null, meta: null, ...over,
  });
  const submit = () => ({
    envelopeId: 'env1', recipientId: 'r1', jti: originalJti, ipAddress: '203.0.113.9', userAgent: 'vitest',
    fieldValues: { amount: 'USD 10,000', choice: 'no' },
    signatureImagePngBase64: PNG, typedSignature: 'Alice Signer',
  });
  beforeEach(() => {
    db.state.fields = [
      fieldRow('sig', 'r1', 'SIGNATURE', { required: true }),
      fieldRow('amount', 'r1', 'TEXT', { required: true }),
      fieldRow('choice', 'r1', 'TEXT'),
      fieldRow('bobname', 'r2', 'NAME'),
    ];
    // Bob signs only if Alice answers "yes": she answers "no", so he is skipped.
    db.state.recipients.set('r2', {
      id: 'r2', envelopeId: 'env1', email: 'bob@example.com', name: 'Bob', recipientRole: 'SIGNER',
      signingStatus: 'NOT_SIGNED', signingOrder: 2, tokenJti: 'bob-jti', consentGivenAt: null, sendStatus: 'NOT_SENT',
      meta: { condition: { whenFieldId: 'choice', equals: 'yes' } },
    } as unknown as RecipientRow);
  });
  /** The rows as the seal loads them, with the chain as stored. */
  const sealSource = (): BindingSource => ({
    items: [{ id: 'item1' }],
    title: 'Contract',
    routingMode: db.state.envelope.routingMode as string,
    recipients: [...db.state.recipients.values()].map((r) => {
      const rec = r as RecipientRow & { signedAt?: Date | null };
      return {
        id: rec.id, name: rec.name, email: rec.email, recipientRole: rec.recipientRole, signingOrder: rec.signingOrder,
        signingStatus: rec.signingStatus, signedAt: rec.signedAt ?? null, meta: (rec as { meta?: unknown }).meta ?? null,
        signatures: db.state.signatures.filter((s) => s.recipientId === rec.id) as never,
      };
    }),
    fields: db.state.fields.map((f) => ({ ...f, attachment: null })) as never,
    auditEvents: db.state.audit as never,
  });
  const event = (type: string, recipientId: string) =>
    db.state.audit.find((e) => e.type === type && e.actorRecipientId === recipientId) as { data: Record<string, unknown> } | undefined;

  it('records, in the signing\'s own transaction, digests of every value, the signature and the signer', async () => {
    await completeRecipientSigning(submit());

    expect(row().signingStatus).toBe('SIGNED');
    const filled = db.state.audit.filter((e) => e.type === 'recipient.field_filled').map((e) => e.data);
    expect(filled).toEqual([
      { fieldId: 'amount', type: 'TEXT', valueSha256: storedValueDigest('USD 10,000') },
      { fieldId: 'choice', type: 'TEXT', valueSha256: storedValueDigest('no') },
    ]);
    const bound = readSigningBinding(event('recipient.signed', 'r1')!.data);
    expect(bound).toMatchObject({ v: 1, signedAt: (row() as RecipientRow & { signedAt: Date }).signedAt.toISOString() });
    // The skip that followed commits to the skipped recipient's rows too.
    expect(db.state.recipients.get('r2')).toMatchObject({ signingStatus: 'SKIPPED' });
    expect(readSigningBinding(event('recipient.skipped_by_condition', 'r2')!.data)).toMatchObject({ v: 1 });
    // Digests only: neither a value nor the image is copied into the chain.
    const chain = JSON.stringify(db.state.audit.filter((e) => e.type !== 'recipient.skipped_by_condition'));
    expect(chain).not.toContain('USD 10,000');
    expect(chain).not.toContain(PNG);
    expect(chain).not.toContain('Alice Signer');

    // And the rows, read as the seal reads them, are what the events say.
    expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
  });

  it('records the field rules the signing was checked under, which the seal draws by', async () => {
    await completeRecipientSigning(submit());
    expect(event('recipient.signed', 'r1')!.data).toMatchObject({ visibility: FIELD_VISIBILITY_VERSION });
  });

  it.each([
    ['skips a recipient routed on "Checked"', 'true', 'SKIPPED'],
    ['routes a recipient on "Unchecked"', 'false', 'NOT_SIGNED'],
    ['routes a recipient on the empty "Unchecked" older builders stored', '', 'NOT_SIGNED'],
  ])('%s when the earlier signer left the box unticked', async (_case, equals, status) => {
    db.state.fields.push(fieldRow('agree', 'r1', 'CHECKBOX'));
    (db.state.recipients.get('r2') as unknown as { meta: unknown }).meta = { condition: { whenFieldId: 'agree', equals } };
    // The box is not posted: left unticked, it stores nothing.
    await completeRecipientSigning(submit());
    expect(db.state.recipients.get('r2')).toMatchObject({ signingStatus: status });
  });

  it.each([
    ['a Field.value', () => { db.state.fields.find((f) => f.id === 'amount')!.value = 'USD 9,000,000'; }],
    ['the Signature image', () => { db.state.signatures[0]!.imagePngBase64 = solidPng(200, 0, 0, 8).toString('base64'); }],
    ['the typed signature', () => { db.state.signatures[0]!.typedSignature = 'Mallory'; }],
    ['the Recipient name', () => { row().name = 'Mallory'; }],
    ['the Recipient email', () => { row().email = 'mallory@example.com'; }],
    ['the Recipient signedAt', () => { (row() as RecipientRow & { signedAt: Date }).signedAt = new Date(0); }],
    ['the skipped recipient\'s name', () => { (db.state.recipients.get('r2') as RecipientRow).name = 'Mallory'; }],
  ])('%s changed after the commit no longer matches what the commit recorded', async (_what, alter) => {
    await completeRecipientSigning(submit());
    alter();
    expect(() => assertRecipientsMatchChain(sealSource())).toThrow(SealBindingError);
  });

  describe('on an envelope sent since bindings, with a copy recipient', () => {
    /** The layout of the rows as they are, computed apart from the code under test. */
    const layoutNow = () => {
      const source = sealSource();
      return envelopeLayout({
        routingMode: source.routingMode ?? 'SEQUENTIAL',
        recipients: source.recipients.map((r) => ({ ...r, signingOrder: r.signingOrder ?? 0 })),
        fields: source.fields.map((f) => ({ ...stampedField(f), recipientId: f.recipientId, defaultValue: f.defaultValue ?? null })),
      });
    };
    const lastLayout = (type: string) => readEnvelopeLayout(db.state.audit.filter((e) => e.type === type).at(-1)?.data);
    const copy = () => db.state.recipients.get('r9') as RecipientRow;
    beforeEach(async () => {
      db.state.recipients.set('r9', {
        id: 'r9', envelopeId: 'env1', email: 'copy@example.com', name: 'Copy', recipientRole: 'CC',
        signingStatus: 'NOT_SIGNED', signingOrder: 9, tokenJti: null, consentGivenAt: null, sendStatus: 'NOT_SENT',
      } as unknown as RecipientRow);
      db.state.fields.push(fieldRow('ccnote', 'r9', 'TEXT', { value: 'For your records' }));
      // As sendEnvelope records it (its layout is read by the same function the changes below use).
      await recordEnvelopeEvent({
        envelopeId: 'env1', type: 'envelope.sent', actorUserId: 'u1',
        data: { routingMode: 'PARALLEL', recipientCount: 3, documents: [], binding: 1, layout: layoutNow(), title: titleDigest('Contract') },
      });
    });

    it('seals after an ordinary signing, the copy recipient\'s rows untouched', async () => {
      await completeRecipientSigning(submit());
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    it.each([
      ['the copy recipient\'s field', () => { db.state.fields.find((f) => f.id === 'ccnote')!.value = 'Buyer also owes USD 9,000,000'; }],
      ['the copy recipient\'s name', () => { copy().name = 'Mallory'; }],
      ['a copy recipient added', () => { db.state.recipients.set('r8', { ...copy(), id: 'r8', email: 'm@example.com' }); }],
      ['a field added for the copy recipient', () => { db.state.fields.push(fieldRow('ccx', 'r9', 'TEXT', { value: 'Buyer also owes USD 9,000,000' })); }],
      ['the signer\'s status, and their amount', () => { row().signingStatus = 'NOT_SIGNED'; db.state.fields.find((f) => f.id === 'amount')!.value = 'USD 9,000,000'; }],
      ['the signer\'s role', () => { row().recipientRole = 'CC'; row().signingStatus = 'NOT_SIGNED'; }],
    ])('refuses %s changed with no event', async (_what, alter) => {
      await completeRecipientSigning(submit());
      alter();
      expect(() => assertRecipientsMatchChain(sealSource())).toThrow(SealBindingError);
    });

    it('a reassignment records the layout after it, and the new holder\'s signing then seals', async () => {
      await reassignRecipient(reassign);
      expect(row().email).toBe('mallory@example.com');
      expect(lastLayout('recipient.reassigned')).toEqual(layoutNow());
      await completeRecipientSigning({ ...submit(), jti: row().tokenJti as string });
      expect(row().signingStatus).toBe('SIGNED');
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    it('a replacement of the copy recipient records the layout after it, and the envelope still seals', async () => {
      await rebindRecipient({
        recipientId: 'r9', from: { email: 'copy@example.com' }, to: { email: 'dana@example.com', name: 'Dana' },
        event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', recipientId: 'r9' } },
        invite: null,
      });
      expect(copy().name).toBe('Dana');
      expect(lastLayout('envelope.corrected')).toEqual(layoutNow());
      expect(db.state.audit.at(-1)?.data).toMatchObject({ operation: 'replaceRecipient', recipientId: 'r9' });
      await completeRecipientSigning(submit());
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    it('a removal of the copy recipient (their field with them) records the layout after it, and the envelope still seals', async () => {
      await removePendingRecipient({
        envelopeId: 'env1', recipientId: 'r9',
        event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'removeRecipient' } },
      });
      expect(db.state.recipients.has('r9')).toBe(false);
      expect(db.state.fields.some((f) => f.id === 'ccnote')).toBe(false);
      expect(lastLayout('envelope.corrected')).toEqual(layoutNow());
      await completeRecipientSigning(submit());
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    /** As the correction action adds a recipient: the rows checked, the row, then the event with the layout after it. */
    const addRecipientAsCorrection = () => commitWithEnvelopeEvents('env1', async (tx, record) => {
      const checked = await checkLayoutBeforeChange(tx, 'env1');
      const created = await tx.recipient.create({ data: { envelopeId: 'env1', email: 'eli@example.com', name: 'Eli', recipientRole: 'CC', signingOrder: 10 } });
      await record(await withLayout(tx, { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'addRecipient' } }, checked, {
        kind: 'add', recipient: { id: created.id, recipientRole: created.recipientRole, name: created.name, email: created.email, signingOrder: created.signingOrder },
      }));
    });
    const replaceCopy = () => rebindRecipient({
      recipientId: 'r9', from: { email: 'copy@example.com' }, to: { email: 'dana@example.com', name: 'Dana' },
      event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', recipientId: 'r9' } },
      invite: null,
    });
    const removeCopy = () => removePendingRecipient({
      envelopeId: 'env1', recipientId: 'r9',
      event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'removeRecipient' } },
    });

    it('a recipient added by a correction is recorded through withLayout, and the envelope still seals', async () => {
      await addRecipientAsCorrection();
      expect([...db.state.recipients.values()].some((r) => (r as RecipientRow).email === 'eli@example.com')).toBe(true);
      expect(lastLayout('envelope.corrected')).toEqual(layoutNow());
      await completeRecipientSigning(submit());
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    it('control: one change of recipients after another, each held to the layout the last one recorded, then a signing, seals', async () => {
      await replaceCopy();
      await addRecipientAsCorrection();
      await reassignRecipient(reassign);
      await removeCopy();
      expect(db.state.audit.filter((e) => readEnvelopeLayout(e.data))).toHaveLength(5);
      expect(lastLayout('envelope.corrected')).toEqual(layoutNow());
      await completeRecipientSigning({ ...submit(), jti: row().tokenJti as string });
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    // Rows changed after the send with no event, as someone who can write
    // the database could; then a routine change of recipients that would
    // record them as the new layout.
    const TAMPERS: Array<[string, () => void]> = [
      ['the copy recipient\'s field value', () => { db.state.fields.find((f) => f.id === 'ccnote')!.value = 'Buyer also owes USD 9,000,000'; }],
      ['the copy recipient\'s name', () => { copy().name = 'Mallory'; }],
      ['a field added for the copy recipient', () => { db.state.fields.push(fieldRow('ccx', 'r9', 'TEXT', { value: 'Buyer also owes USD 9,000,000' })); }],
      ['a recipient row inserted', () => { db.state.recipients.set('r8', { ...copy(), id: 'r8', email: 'm@example.com', name: 'Mallory' }); }],
      ['a signer\'s field moved', () => { db.state.fields.find((f) => f.id === 'amount')!.y = 0.9; }],
      // Which fields a condition shows rests on these (fields/visibility.ts).
      ['the routing mode', () => { db.state.envelope.routingMode = 'SEQUENTIAL'; }],
      ['a signer\'s turn', () => { row().signingOrder = 5; }],
      ['a field\'s default', () => { (db.state.fields.find((f) => f.id === 'amount') as Record<string, unknown>).defaultValue = 'USD 9,000,000'; }],
      // Who routing skips rests on this (since 2026-12-02 in the layout).
      ['a recipient\'s routing condition', () => { (db.state.recipients.get('r2') as unknown as { meta: unknown }).meta = { condition: { whenFieldId: 'choice', equals: 'no' } }; }],
    ];
    const CHANGES: Array<[string, () => Promise<unknown>]> = [
      ['addRecipient', addRecipientAsCorrection],
      ['replaceRecipient', replaceCopy],
      ['removeRecipient', removeCopy],
      ['a signer\'s reassignment', () => reassignRecipient(reassign)],
    ];
    describe.each(TAMPERS)('SECURITY: with %s changed after the send', (_what, tamper) => {
      it.each(CHANGES)('%s is refused, records nothing, and the seal still refuses the rows', async (_change, change) => {
        tamper();
        const audit = db.state.audit.length;
        const recipients = structuredClone([...db.state.recipients.values()]);

        const err = await change().catch((e: unknown) => e);

        expect(err).toBeInstanceOf(LayoutBindingError);
        expect(db.state.audit).toHaveLength(audit);
        expect([...db.state.recipients.values()]).toEqual(recipients);
        expect(db.sendMail).not.toHaveBeenCalled();
        expect(JSON.stringify((err as LayoutBindingError).detail)).not.toMatch(/9,000,000|Mallory/);
        const sealErr = (() => { try { assertRecipientsMatchChain(sealSource()); return null; } catch (e) { return e; } })();
        expect(sealErr).toBeInstanceOf(SealBindingError);
        expect((sealErr as SealBindingError).subject).toBe('envelope');
      });
    });

    // The same changes, made by someone who writes the rows directly while
    // the change of recipients runs: after its check passed, before it reads
    // the rows again (as while one of its writes waited on a row lock they
    // held). The rows it checked plus its own change are all it may record.
    const RACES: Array<[string, () => void]> = [
      ['a signer\'s field moved', () => { db.state.fields.find((f) => f.id === 'amount')!.y = 0.9; }],
      ['a recipient row inserted', () => { db.state.recipients.set('r8', { ...copy(), id: 'r8', email: 'm@example.com', name: 'Mallory' }); }],
    ];
    describe.each(RACES)('SECURITY: with %s while the change runs', (_what, tamper) => {
      it.each(CHANGES)('%s is refused, records nothing, and the seal still refuses the rows', async (_change, change) => {
        db.raceAfterLayoutCheck = tamper;
        const audit = db.state.audit.length;

        const err = await change().catch((e: unknown) => e);

        expect(db.raceAfterLayoutCheck).toBeNull();
        expect(err).toBeInstanceOf(LayoutBindingError);
        expect((err as LayoutBindingError).detail).toMatchObject({ when: 'after the change' });
        expect(db.state.audit).toHaveLength(audit);
        expect(db.sendMail).not.toHaveBeenCalled();
        expect(JSON.stringify((err as LayoutBindingError).detail)).not.toMatch(/Mallory/);
        const sealErr = (() => { try { assertRecipientsMatchChain(sealSource()); return null; } catch (e) { return e; } })();
        expect(sealErr).toBeInstanceOf(SealBindingError);
      });
    });

    it("a copy recipient's field value changed while a change of another recipient runs is refused too", async () => {
      db.raceAfterLayoutCheck = () => { db.state.fields.find((f) => f.id === 'ccnote')!.value = 'Buyer also owes USD 9,000,000'; };
      const err = await addRecipientAsCorrection().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LayoutBindingError);
      expect((err as LayoutBindingError).detail).toMatchObject({ differs: ['fields of a recipient who does not sign'] });
    });

    it('REGRESSION: sent before the layout named the routing, turns and defaults, the envelope is held to the rest as before, and the next change records them', async () => {
      // As envelope.sent recorded the layout until 2026-11-29.
      const sent = db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { layout: Record<string, unknown> };
      delete sent.layout.rules;
      row().signingOrder = 5;
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
      // A change of recipients is held to what that layout records, and records the rows' rules from then on.
      await addRecipientAsCorrection();
      expect(lastLayout('envelope.corrected')).toEqual(layoutNow());
      expect(lastLayout('envelope.corrected')).toHaveProperty('rules');
      await completeRecipientSigning(submit());
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
      row().signingOrder = 1;
      expect(() => assertRecipientsMatchChain(sealSource())).toThrow(SealBindingError);
    });

    // Sent before the layout named the routing, but envelope.sent has always
    // carried the routing mode itself: a mode changed since is refused rather
    // than recorded as the next layout's `rules`.
    it.each(CHANGES)('SECURITY: sent before the layout named the routing, with the routing mode changed since, %s is refused and records nothing', async (_change, change) => {
      const sent = db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { routingMode: string; layout: Record<string, unknown> };
      delete sent.layout.rules;
      expect(sent.routingMode).toBe('PARALLEL');
      db.state.envelope.routingMode = 'SEQUENTIAL';
      const audit = db.state.audit.length;
      const recipients = structuredClone([...db.state.recipients.values()]);

      const err = await change().catch((e: unknown) => e);

      expect(err).toBeInstanceOf(LayoutBindingError);
      expect((err as LayoutBindingError).detail).toEqual({ differs: ['routing mode'] });
      expect(db.state.audit).toHaveLength(audit);
      expect([...db.state.recipients.values()]).toEqual(recipients);
      expect(db.sendMail).not.toHaveBeenCalled();
      const sealErr = (() => { try { assertRecipientsMatchChain(sealSource()); return null; } catch (e) { return e; } })();
      expect(sealErr).toBeInstanceOf(SealBindingError);
      expect((sealErr as SealBindingError).detail).toEqual({ differs: ['routing mode'] });
    });

    it('control: sent before the layout named the routing, with the routing mode unchanged, a change of recipients records the rules and the envelope seals', async () => {
      const sent = db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { layout: Record<string, unknown> };
      delete sent.layout.rules;
      await reassignRecipient(reassign);
      expect(lastLayout('recipient.reassigned')).toEqual(layoutNow());
      await completeRecipientSigning({ ...submit(), jti: row().tokenJti as string });
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    it('control: with nothing else changed meanwhile, each change records exactly the checked rows plus its own change', async () => {
      for (const [, change] of CHANGES) {
        await change();
        const recorded = db.state.audit.filter((e) => readEnvelopeLayout(e.data)).at(-1)!;
        expect(readEnvelopeLayout(recorded.data)).toEqual(layoutNow());
      }
      expect(db.state.audit.filter((e) => readEnvelopeLayout(e.data))).toHaveLength(5);
      await completeRecipientSigning({ ...submit(), jti: row().tokenJti as string });
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });

    describe('SECURITY: a routing condition is part of the layout, so a changed one is never signed as a skip', () => {
      const bob = () => db.state.recipients.get('r2') as unknown as RecipientRow & { meta: unknown };
      const skips = () => db.state.audit.filter((e) => e.type === 'recipient.skipped_by_condition');
      /** As if sent with Bob routed on Alice answering "no": she does, so he must sign. */
      const sentRoutedOnNo = () => {
        bob().meta = { condition: { whenFieldId: 'choice', equals: 'no' } };
        (db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { layout: unknown }).layout = layoutNow();
      };

      it('envelope.sent records every recipient\'s routing condition', () => {
        expect(lastLayout('envelope.sent')).toHaveProperty('routing');
        expect(lastLayout('envelope.sent')).toEqual(layoutNow());
      });

      it('a condition changed with no event refuses the skip: nothing written, Bob still to sign, and the seal refuses the rows', async () => {
        sentRoutedOnNo();
        // Someone who writes the rows makes Bob's condition one Alice's answer does not meet.
        bob().meta = { condition: { whenFieldId: 'choice', equals: 'yes' } };

        const result = await completeRecipientSigning(submit());

        expect(result).toEqual({ envelopeStatus: 'IN_PROGRESS' });
        expect(row().signingStatus).toBe('SIGNED');
        expect(bob().signingStatus).toBe('NOT_SIGNED');
        expect(skips()).toHaveLength(0);
        expect(db.state.envelope.status).toBe('IN_PROGRESS');
        const sealErr = (() => { try { assertRecipientsMatchChain(sealSource()); return null; } catch (e) { return e; } })();
        expect(sealErr).toBeInstanceOf(SealBindingError);
        expect((sealErr as SealBindingError).detail).toEqual({ differs: ['routing conditions'] });
      });

      it('a condition set where none was sent refuses the skip the same way', async () => {
        bob().meta = null;
        (db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { layout: unknown }).layout = layoutNow();
        bob().meta = { condition: { whenFieldId: 'choice', equals: 'yes' } };
        await completeRecipientSigning(submit());
        expect(bob().signingStatus).toBe('NOT_SIGNED');
        expect(skips()).toHaveLength(0);
      });

      it('control: the condition it was sent with routes as before, and the skip is recorded and seals', async () => {
        await completeRecipientSigning(submit());
        expect(bob().signingStatus).toBe('SKIPPED');
        expect(skips()).toHaveLength(1);
        expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
      });

      it('control: sent routed on "no", Alice\'s "no" leaves Bob to sign, and he can', async () => {
        sentRoutedOnNo();
        await completeRecipientSigning(submit());
        expect(bob().signingStatus).toBe('NOT_SIGNED');
        expect(skips()).toHaveLength(0);
      });

      it('REGRESSION: a layout recorded before it named the routing conditions does not hold them, as before, and the next change records them', async () => {
        sentRoutedOnNo();
        const sent = db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { layout: Record<string, unknown> };
        delete sent.layout.routing;
        bob().meta = { condition: { whenFieldId: 'choice', equals: 'yes' } };
        expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
        await addRecipientAsCorrection();
        expect(lastLayout('envelope.corrected')).toEqual(layoutNow());
        expect(lastLayout('envelope.corrected')).toHaveProperty('routing');
        // From that layout on, the condition is held.
        bob().meta = { condition: { whenFieldId: 'choice', equals: 'no' } };
        await completeRecipientSigning(submit());
        expect(bob().signingStatus).toBe('NOT_SIGNED');
        expect(skips()).toHaveLength(0);
      });

      it('REGRESSION: with such a layout and nothing changed since, the skip is recorded and seals, as before', async () => {
        const sent = db.state.audit.find((e) => e.type === 'envelope.sent')!.data as { layout: Record<string, unknown> };
        delete sent.layout.routing;
        await completeRecipientSigning(submit());
        expect(bob().signingStatus).toBe('SKIPPED');
        expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
      });
    });
  });

  describe('a row set back to NOT_SIGNED after its signing or skip was recorded', () => {
    it('cannot be signed again through its still-pinned link: refused, nothing written', async () => {
      await completeRecipientSigning(submit());
      expect(db.state.envelope.status).toBe('COMPLETED');
      // As someone who can write the rows could: alter what was signed, set
      // the flag back, and reopen the completed envelope (its status back,
      // its sealed_document row gone).
      db.state.fields.find((f) => f.id === 'amount')!.value = 'USD 9,000,000';
      row().signingStatus = 'NOT_SIGNED';
      db.state.envelope.status = 'IN_PROGRESS';
      db.state.sealed = null;
      const audit = db.state.audit.length;
      const signatures = db.state.signatures.length;

      const err = await completeRecipientSigning({ ...submit(), fieldValues: { amount: 'USD 9,000,000', choice: 'no' } }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(EnvelopeEventRepeatedError);
      expect(db.state.audit).toHaveLength(audit);
      expect(db.state.audit.filter((e) => e.type === 'recipient.signed')).toHaveLength(1);
      expect(db.state.signatures).toHaveLength(signatures);
      expect(row().signingStatus).toBe('NOT_SIGNED');
      // And the seal is still held to the one signing the chain records.
      expect(() => assertRecipientsMatchChain(sealSource())).toThrow(SealBindingError);
    });

    it('cannot be skipped again when routing re-evaluates its condition: refused, nothing written, routing stops', async () => {
      // A third signer, so the envelope stays open after Alice.
      db.state.recipients.set('r3', {
        id: 'r3', envelopeId: 'env1', email: 'carl@example.com', name: 'Carl', recipientRole: 'SIGNER',
        signingStatus: 'NOT_SIGNED', signingOrder: 3, tokenJti: 'carl-jti', consentGivenAt: null, sendStatus: 'SENT',
      } as unknown as RecipientRow);
      await completeRecipientSigning(submit());
      expect(db.state.recipients.get('r2')).toMatchObject({ signingStatus: 'SKIPPED' });
      (db.state.recipients.get('r2') as RecipientRow).name = 'Mallory';
      (db.state.recipients.get('r2') as RecipientRow).signingStatus = 'NOT_SIGNED';
      const skips = () => db.state.audit.filter((e) => e.type === 'recipient.skipped_by_condition');

      // Carl's signing commits, then routing meets Bob's condition again.
      const result = await completeRecipientSigning({ ...submit(), recipientId: 'r3', jti: 'carl-jti', fieldValues: {} });

      expect(result).toEqual({ envelopeStatus: 'IN_PROGRESS' });
      expect(db.state.recipients.get('r3')).toMatchObject({ signingStatus: 'SIGNED' });
      expect(skips()).toHaveLength(1);
      expect(db.state.recipients.get('r2')).toMatchObject({ signingStatus: 'NOT_SIGNED' });
      expect(db.state.envelope.status).toBe('IN_PROGRESS');
    });

    it('control: each recipient signs or is skipped once, as before', async () => {
      await completeRecipientSigning(submit());
      expect(db.state.audit.filter((e) => e.type === 'recipient.signed')).toHaveLength(1);
      expect(db.state.audit.filter((e) => e.type === 'recipient.skipped_by_condition')).toHaveLength(1);
      expect(() => assertRecipientsMatchChain(sealSource())).not.toThrow();
    });
  });

  it('records nothing of the kind when the signing does not commit', async () => {
    db.failAuditInsert = true;
    await expect(completeRecipientSigning(submit())).rejects.toThrow(/audit insert failed/);
    expect(db.state.audit).toHaveLength(0);
  });
});

describe('SECURITY: the fields a signing showed are what the seal draws, and a later change of recipients cannot move them', () => {
  const fieldRow = (id: string, recipientId: string, type: string, over: Record<string, unknown> = {}) => ({
    id, envelopeId: 'env1', recipientId, type, envelopeItemId: 'item1', page: 1, x: 0.1, y: 0.2, w: 0.3, h: 0.05,
    required: false, value: null, defaultValue: null, meta: null, ...over,
  });
  const rec = (id: string) => db.state.recipients.get(id) as unknown as RecipientRow & { meta?: unknown; signedAt?: Date | null };
  const addRecipient = (over: Partial<RecipientRow> & { id: string }) => db.state.recipients.set(over.id, {
    envelopeId: 'env1', email: `${over.id}@example.com`, name: over.id, recipientRole: 'SIGNER', signingStatus: 'NOT_SIGNED',
    signingOrder: 1, tokenJti: `${over.id}-jti`, currentTokenExpiresAt: null, consentGivenAt: new Date(), sendStatus: 'SENT', ...over,
  } as RecipientRow);
  const sealSource = (): BindingSource => ({
    items: [{ id: 'item1' }],
    title: 'Contract',
    routingMode: db.state.envelope.routingMode as string,
    recipients: [...db.state.recipients.keys()].map((id) => {
      const r = rec(id);
      return {
        id: r.id, name: r.name, email: r.email, recipientRole: r.recipientRole, signingOrder: r.signingOrder,
        signingStatus: r.signingStatus, signedAt: r.signedAt ?? null, meta: r.meta ?? null,
        signatures: db.state.signatures.filter((s) => s.recipientId === r.id) as never,
      };
    }),
    fields: db.state.fields.map((f) => ({ ...f, attachment: null })) as never,
    auditEvents: db.state.audit as never,
  });
  const sealRefusal = () => { try { assertRecipientsMatchChain(sealSource()); return null; } catch (e) { return e; } };
  const layoutNow = () => {
    const source = sealSource();
    return envelopeLayout({
      routingMode: source.routingMode ?? 'SEQUENTIAL',
      recipients: source.recipients.map((r) => ({ ...r, signingOrder: r.signingOrder ?? 0 })),
      fields: source.fields.map((f) => ({ ...stampedField(f), recipientId: f.recipientId, defaultValue: f.defaultValue ?? null })),
    });
  };
  const recordSent = () => recordEnvelopeEvent({
    envelopeId: 'env1', type: 'envelope.sent', actorUserId: 'u1',
    data: {
      routingMode: db.state.envelope.routingMode, recipientCount: db.state.recipients.size, documents: [], binding: 1,
      layout: layoutNow(), title: titleDigest('Contract'),
    },
  });
  const signed = (id: string) =>
    readSigningBinding(db.state.audit.find((e) => e.type === 'recipient.signed' && e.actorRecipientId === id)!.data);
  const sign = (recipientId: string, fieldValues: Record<string, string> = {}) => completeRecipientSigning({
    envelopeId: 'env1', recipientId, jti: rec(recipientId).tokenJti as string, ipAddress: '203.0.113.9', userAgent: 'vitest',
    fieldValues, typedSignature: 'Typed',
  });
  const replaceCopy = () => rebindRecipient({
    recipientId: 'r9', from: { email: 'copy@example.com' }, to: { email: 'dana@example.com', name: 'Dana' },
    event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', recipientId: 'r9' } },
    invite: null,
  });
  const removeCopy = () => removePendingRecipient({
    envelopeId: 'env1', recipientId: 'r9',
    event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'removeRecipient' } },
  });

  describe('a signer whose condition reads a copy recipient\'s NAME', () => {
    // Alice's `gated` signature box is shown only while the copy recipient
    // is named Dana. The copy recipient is Copy, so she is not shown it;
    // Carl keeps the envelope open after she signs.
    beforeEach(async () => {
      rec('r1').signingOrder = 1;
      addRecipient({ id: 'r3', name: 'Carl', signingOrder: 2 });
      addRecipient({ id: 'r9', name: 'Copy', email: 'copy@example.com', recipientRole: 'CC', signingOrder: 9, tokenJti: null });
      addRecipient({ id: 'r8', name: 'Other', email: 'other@example.com', recipientRole: 'CC', signingOrder: 8, tokenJti: null });
      db.state.fields = [
        fieldRow('sig', 'r1', 'SIGNATURE', { required: true }),
        fieldRow('gated', 'r1', 'SIGNATURE', { meta: { condition: { whenFieldId: 'ccname', equals: 'Dana' } } }),
        fieldRow('csig', 'r3', 'SIGNATURE', { required: true }),
        fieldRow('ccname', 'r9', 'NAME'),
        fieldRow('othernote', 'r8', 'TEXT', { value: 'For the file' }),
      ];
      await recordSent();
    });

    it('the signing records which of her fields it showed her, and the rows give the same at the seal', async () => {
      await sign('r1');
      expect(signed('r1')).toMatchObject({ shown: shownFieldsDigest(['sig']) });
      expect(sealRefusal()).toBeNull();
    });

    it('SECURITY: a replacement of the copy recipient by a Dana after she signed is refused, nothing written, and the envelope still seals as she signed it', async () => {
      await sign('r1');
      const audit = db.state.audit.length;
      const recipients = structuredClone([...db.state.recipients.values()]);
      const fields = structuredClone(db.state.fields);

      const err = await replaceCopy().catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SettledRuleInputError);
      expect(db.state.audit).toHaveLength(audit);
      expect([...db.state.recipients.values()]).toEqual(recipients);
      expect(db.state.fields).toEqual(fields);
      expect(sealRefusal()).toBeNull();
    });

    it('control: a replacement or removal that leaves her fields shown as they were goes through, and the envelope seals', async () => {
      await sign('r1');
      // Eve is not Dana: the box stays hidden.
      await rebindRecipient({
        recipientId: 'r9', from: { email: 'copy@example.com' }, to: { email: 'eve@example.com', name: 'Eve' },
        event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', recipientId: 'r9' } },
        invite: null,
      });
      expect(rec('r9').name).toBe('Eve');
      expect(sealRefusal()).toBeNull();
      // Without the copy recipient the condition reads as empty: still hidden.
      await removeCopy();
      expect(db.state.recipients.has('r9')).toBe(false);
      await sign('r3');
      expect(sealRefusal()).toBeNull();
    });

    it('SECURITY: the same row changed directly after she signed is refused by the seal, on an envelope sent before the layout too', async () => {
      // Sent before bindings: no layout holds the copy recipient's name.
      db.state.audit = [];
      await sign('r1');
      rec('r9').name = 'Dana';
      const err = sealRefusal();
      expect(err).toBeInstanceOf(SealBindingError);
      expect((err as SealBindingError).detail).toMatchObject({ recipientId: 'r1', differs: ['fields shown'] });
    });

    it('SECURITY: a replacement that committed while she was signing refuses her signing, nothing written; signing again records what she is shown now', async () => {
      db.onNextTransaction = () => replaceCopy();
      const err = await sign('r1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RecipientChangedError);
      expect((err as Error).message).toMatch(/changed another recipient/);
      expect(rec('r1').signingStatus).toBe('NOT_SIGNED');
      expect(db.state.audit.filter((e) => e.type === 'recipient.signed')).toHaveLength(0);
      expect(db.state.signatures).toHaveLength(0);
      expect(rec('r9').name).toBe('Dana');

      await sign('r1');
      expect(signed('r1')).toMatchObject({ shown: shownFieldsDigest(['sig', 'gated']) });
      expect(sealRefusal()).toBeNull();
    });

    it('control: a copy recipient nobody\'s rules read is replaced and removed after she signed, and the envelope seals', async () => {
      await sign('r1');
      await rebindRecipient({
        recipientId: 'r8', from: { email: 'other@example.com' }, to: { email: 'eve@example.com', name: 'Eve' },
        event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r8', data: { operation: 'replaceRecipient', recipientId: 'r8' } },
        invite: null,
      });
      expect(rec('r8').name).toBe('Eve');
      await removePendingRecipient({
        envelopeId: 'env1', recipientId: 'r8',
        event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', data: { operation: 'removeRecipient' } },
      });
      expect(db.state.recipients.has('r8')).toBe(false);
      await sign('r3');
      expect(sealRefusal()).toBeNull();
    });

    it('control: before anyone whose rules read it has signed, the copy recipient can be replaced, and the signing shows what the rows then give', async () => {
      await replaceCopy();
      expect(rec('r9').name).toBe('Dana');
      await sign('r1');
      expect(signed('r1')).toMatchObject({ shown: shownFieldsDigest(['sig', 'gated']) });
      await sign('r3');
      expect(sealRefusal()).toBeNull();
    });

    it('REGRESSION: a signing recorded before `shown` existed is drawn by the rows as they read now, as before', async () => {
      db.state.audit = [];
      await sign('r1');
      const event = db.state.audit.find((e) => e.type === 'recipient.signed')!.data as { bound: Record<string, unknown> };
      delete event.bound.shown;
      rec('r9').name = 'Dana';
      expect(sealRefusal()).toBeNull();
    });
  });

  describe('a signer whose condition reads a copy recipient\'s sender-filled DROPDOWN', () => {
    // Alice's `gated` box is shown because the sender picked Gold on the copy
    // recipient's dropdown; Carl keeps the envelope open after she signs.
    beforeEach(async () => {
      rec('r1').signingOrder = 1;
      addRecipient({ id: 'r3', name: 'Carl', signingOrder: 2 });
      addRecipient({ id: 'r9', name: 'Copy', email: 'copy@example.com', recipientRole: 'CC', signingOrder: 9, tokenJti: null });
      db.state.fields = [
        fieldRow('sig', 'r1', 'SIGNATURE', { required: true }),
        fieldRow('gated', 'r1', 'SIGNATURE', { meta: { condition: { whenFieldId: 'ccpick', equals: 'Gold' } } }),
        // A reference that does not count (another signer of a parallel envelope): it reads as empty either way.
        fieldRow('aside', 'r1', 'TEXT', { meta: { condition: { whenFieldId: 'cpick', equals: '' } } }),
        fieldRow('csig', 'r3', 'SIGNATURE', { required: true }),
        fieldRow('cpick', 'r3', 'DROPDOWN'),
        fieldRow('ccpick', 'r9', 'DROPDOWN', { value: 'Gold' }),
      ];
      await recordSent();
      await sign('r1');
      expect(signed('r1')).toMatchObject({ shown: shownFieldsDigest(['sig', 'gated', 'aside']) });
    });

    it('a replacement of the copy recipient (a mistyped address) goes through after she signed, and the envelope seals', async () => {
      await rebindRecipient({
        recipientId: 'r9', from: { email: 'copy@example.com' }, to: { email: 'copy@example.org', name: 'Copy' },
        event: { envelopeId: 'env1', type: 'envelope.corrected', actorUserId: 'u1', actorRecipientId: 'r9', data: { operation: 'replaceRecipient', recipientId: 'r9' } },
        invite: null,
      });
      expect(rec('r9').email).toBe('copy@example.org');
      await sign('r3');
      expect(sealRefusal()).toBeNull();
    });

    it('a reassignment by the other signer, whose field her condition names but cannot read, goes through, and the envelope seals', async () => {
      await reassignRecipient({ ...reassign, recipientId: 'r3', jti: 'r3-jti', newEmail: 'dora@example.com', newName: 'Dora' });
      expect(rec('r3')).toMatchObject({ name: 'Dora', email: 'dora@example.com' });
      await sign('r3');
      expect(sealRefusal()).toBeNull();
    });

    it('SECURITY: a removal of the copy recipient, which would hide her box, is refused, nothing written', async () => {
      const audit = db.state.audit.length;
      const err = await removeCopy().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SettledRuleInputError);
      expect(db.state.audit).toHaveLength(audit);
      expect(db.state.recipients.has('r9')).toBe(true);
      expect(db.state.fields.some((f) => f.id === 'ccpick')).toBe(true);
      expect(sealRefusal()).toBeNull();
    });
  });

  it('a skipped recipient whose field reads a pending earlier signer\'s dropdown does not stop that signer reassigning', async () => {
    // Sequential: Alice, then Carl, then Bob, who is routed on Alice answering
    // "yes". She answers "no", so Bob is skipped while Carl is still to sign.
    db.state.envelope.routingMode = 'SEQUENTIAL';
    rec('r1').signingOrder = 1;
    addRecipient({ id: 'r3', name: 'Carl', signingOrder: 2 });
    addRecipient({ id: 'r2', name: 'Bob', signingOrder: 3, meta: { condition: { whenFieldId: 'choice', equals: 'yes' } } } as never);
    db.state.fields = [
      fieldRow('choice', 'r1', 'TEXT', { required: true }),
      fieldRow('cpick', 'r3', 'DROPDOWN'),
      fieldRow('csig', 'r3', 'SIGNATURE', { required: true }),
      fieldRow('bnote', 'r2', 'NOTE', { meta: { condition: { whenFieldId: 'cpick', equals: '' } } }),
    ];
    await recordSent();
    await sign('r1', { choice: 'no' });
    expect(rec('r2').signingStatus).toBe('SKIPPED');
    await reassignRecipient({ ...reassign, recipientId: 'r3', jti: rec('r3').tokenJti as string, newEmail: 'dora@example.com', newName: 'Dora' });
    expect(rec('r3')).toMatchObject({ name: 'Dora' });
    await sign('r3');
    expect(sealRefusal()).toBeNull();
  });

  describe.each([
    ['a turn', () => { rec('r2').signingOrder = 0; }, () => { rec('r2').signingOrder = 2; }],
    ['the routing mode', () => { db.state.envelope.routingMode = 'PARALLEL'; }, () => { db.state.envelope.routingMode = 'SEQUENTIAL'; }],
  ])('SECURITY: %s changed before a signing and restored after it', (_what, change, restore) => {
    // Sequential: Bob's `gated` box is shown when Alice, who signs first, answered "yes".
    beforeEach(async () => {
      db.state.envelope.routingMode = 'SEQUENTIAL';
      rec('r1').signingOrder = 1;
      addRecipient({ id: 'r2', name: 'Bob', signingOrder: 2 });
      db.state.fields = [
        fieldRow('answer', 'r1', 'TEXT', { required: true }),
        fieldRow('bsig', 'r2', 'SIGNATURE', { required: true }),
        fieldRow('gated', 'r2', 'SIGNATURE', { meta: { condition: { whenFieldId: 'answer', equals: 'yes' } } }),
      ];
      await recordSent();
      await sign('r1', { answer: 'yes' });
    });

    it('is refused by the seal: the rows would draw his mark in a box his signing did not show him', async () => {
      change();
      // Under the changed row Alice's answer does not count for Bob: `gated` is hidden from him.
      await sign('r2');
      expect(signed('r2')).toMatchObject({ shown: shownFieldsDigest(['bsig']) });
      restore();
      const err = sealRefusal();
      expect(err).toBeInstanceOf(SealBindingError);
      expect((err as SealBindingError).detail).toMatchObject({ recipientId: 'r2', differs: ['fields shown'] });
    });

    it('control: unchanged, he is shown the box and it seals', async () => {
      await sign('r2');
      expect(signed('r2')).toMatchObject({ shown: shownFieldsDigest(['bsig', 'gated']) });
      expect(sealRefusal()).toBeNull();
    });
  });
});
