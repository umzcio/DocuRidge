import type { Prisma } from '@prisma/client';
import {
  ACTIONABLE_ROLES,
  LAYOUT_EVENTS,
  chainBindings,
  envelopeLayout,
  layoutDifferences,
  routingCondition,
  routingModeDifference,
  signingBinding,
  stampedField,
  storedValueDigest,
  type EnvelopeLayout,
  type SigningBinding,
  type StampedField,
  type StampedSignature,
} from '../audit/binding';
import { lockEnvelopeChain } from '../audit/envelope';
import { ruleSourceRecipients } from '../fields/visibility';

/**
 * What the chain records about a recipient at the moment they sign or are
 * skipped (audit/binding.ts), computed from the rows as they are stored:
 * read back inside the transaction that wrote them, after its writes, so the
 * digests are of what the seal will later read, not of what was posted.
 */
export async function recipientBindingInTx(
  tx: Prisma.TransactionClient,
  recipientId: string,
  /** A signing's: the ids of the recipient's fields it showed them (audit/binding.ts `shown`). */
  shown?: ReadonlySet<string>,
): Promise<{ bound: SigningBinding; valueSha256: Map<string, string | null> }> {
  const recipient = await tx.recipient.findUnique({
    where: { id: recipientId },
    select: { name: true, email: true, signingStatus: true, signedAt: true },
  });
  if (!recipient) throw new Error('Recipient not found');
  const fields = await tx.field.findMany({
    where: { recipientId },
    select: {
      id: true, type: true, envelopeItemId: true, page: true, x: true, y: true, w: true, h: true,
      value: true, meta: true, required: true,
      attachment: { select: { filename: true, sha256: true, sizeBytes: true } },
    },
  });
  const signatures = await tx.signature.findMany({
    where: { recipientId },
    select: { fieldId: true, imagePngBase64: true, typedSignature: true },
  });
  return {
    bound: signingBinding({
      name: recipient.name,
      email: recipient.email,
      signedAt: recipient.signingStatus === 'SIGNED' ? recipient.signedAt : null,
      fields: fields.map(stampedField),
      signatures,
      ...(shown ? { shown } : {}),
    }),
    valueSha256: new Map(fields.map((f) => [f.id, storedValueDigest(f.value)])),
  };
}

/**
 * The envelope's layout (audit/binding.ts) as the rows are now, for the
 * event about to be recorded in this transaction: at send, and after every
 * change of who the recipients are. Call it after the transaction's own
 * writes. It takes the envelope's chain lock first (the lock the append
 * takes anyway), so two changes cannot each record a layout that misses the
 * other: the later one reads after the earlier one committed, and the latest
 * layout in the chain is the rows' own.
 */
export async function envelopeLayoutInTx(tx: Prisma.TransactionClient, envelopeId: string): Promise<EnvelopeLayout> {
  await lockEnvelopeChain(tx, envelopeId);
  return storedLayout(tx, envelopeId);
}

/**
 * The rows are not what the latest layout in the chain records: they were
 * changed with no event (someone who can write the database, not the app).
 * A change of recipients would record them as the new layout, under the org
 * key, so it is refused with nothing written.
 */
export class LayoutBindingError extends Error {
  readonly code = 'layout_binding';
  constructor(
    /** Ids and fixed words for the log; never a value. */
    readonly detail: Record<string, unknown>,
  ) {
    super(
      "This envelope's recipients or fields are not what its audit trail last recorded, so nothing was changed. Reload and try again; if it happens again, the envelope's stored data was changed outside DocuRidge and it cannot be corrected or sealed.",
    );
    this.name = 'LayoutBindingError';
  }
}

/** What `withLayout` takes as proof that this transaction held the rows to the chain before its own change. */
export interface LayoutChecked {
  readonly tx: Prisma.TransactionClient;
  readonly envelopeId: string;
  /**
   * The rows as they were checked, when they were held to a layout (an
   * envelope sent with `binding`): the layout recorded after the change is
   * worked out from these and the change, never read afresh (`layoutAfterChange`).
   */
  readonly rows?: LayoutRows;
}

/** The rows a layout is worked out from (audit/binding.ts `envelopeLayout`). */
export interface LayoutRows {
  readonly routingMode: string;
  readonly recipients: ReadonlyArray<{
    id: string; recipientRole: string; name: string; email: string; signingOrder: number;
    /** The row's `meta`: its routing condition is part of the layout. */
    meta: unknown;
    /** Only for a recipient who does not sign: theirs are part of the layout. */
    signatures: ReadonlyArray<StampedSignature>;
  }>;
  readonly fields: ReadonlyArray<StampedField & { recipientId: string; defaultValue: string | null }>;
}

/**
 * The one change of recipients an event that records a layout makes:
 *   - `add`: a recipient row, with its turn, no fields and no marks;
 *   - `rebind`: a recipient row names someone else (name and email; the role
 *     stays), and its fields lose the files the previous holder attached;
 *   - `remove`: a recipient row and its fields (their attachments with them;
 *     a mark anchored to one of those fields keeps no anchor).
 */
export type LayoutChange =
  | { kind: 'add'; recipient: { id: string; recipientRole: string; name: string; email: string; signingOrder: number } }
  | { kind: 'rebind'; recipientId: string; name: string; email: string }
  | { kind: 'remove'; recipientId: string };

/** `rows` with `change` made to them. */
export function rowsAfterChange(rows: LayoutRows, change: LayoutChange): LayoutRows {
  switch (change.kind) {
    case 'add':
      // A recipient added after send has no routing condition (the correction writes none).
      return { ...rows, recipients: [...rows.recipients, { ...change.recipient, meta: null, signatures: [] }] };
    case 'rebind':
      return {
        ...rows,
        recipients: rows.recipients.map((r) => (r.id === change.recipientId ? { ...r, name: change.name, email: change.email } : r)),
        fields: rows.fields.map((f) => (f.recipientId === change.recipientId ? { ...f, attachment: null } : f)),
      };
    case 'remove': {
      const gone = new Set(rows.fields.filter((f) => f.recipientId === change.recipientId).map((f) => f.id));
      return {
        ...rows,
        recipients: rows.recipients
          .filter((r) => r.id !== change.recipientId)
          .map((r) => ({
            ...r,
            signatures: r.signatures.map((s) => (s.fieldId !== null && gone.has(s.fieldId) ? { ...s, fieldId: null } : s)),
          })),
        fields: rows.fields.filter((f) => f.recipientId !== change.recipientId),
      };
    }
  }
}

/**
 * The layout to record for a change of recipients: the checked rows with
 * the event's own change made to them, and nothing else. `after` is the
 * layout of the rows as this transaction reads them after its writes (with
 * the chain lock still held). At READ COMMITTED each statement sees what
 * other transactions committed before it, so someone who writes the rows
 * directly (with no chain lock to wait for) could slip a change in between
 * the check and that read, for instance while one of this transaction's
 * writes waited on a row lock they held. Such a change is refused,
 * nothing written, rather than recorded under the org key; one made after
 * the read is not in the layout recorded, so the seal refuses the rows.
 */
export function layoutAfterChange(rows: LayoutRows, change: LayoutChange, after: EnvelopeLayout): EnvelopeLayout {
  const expected = envelopeLayout(rowsAfterChange(rows, change));
  const differs = layoutDifferences(expected, after);
  if (differs.length > 0) throw new LayoutBindingError({ differs, when: 'after the change', change: change.kind });
  return expected;
}

/**
 * Before a change of recipients writes anything: with the chain lock held,
 * the rows as they are must give the latest layout in the chain. A new
 * layout is recorded from the rows after the change, so without this a
 * routine correction or reassignment would turn rows changed with no event
 * (a field value of a copy recipient, a recipient renamed or added) into a
 * signed commitment, and the seal, which holds the rows to the latest layout,
 * would then sign them. With it, and with `layoutAfterChange` holding the
 * rows read after the writes to the checked rows plus the change, the new
 * layout differs from the one before only by the change the event makes.
 *
 * Only on an envelope sent with `binding`: one sent before has no layout to
 * hold the rows to, and the seal does not hold them to one.
 *
 * Lock order: a caller that writes a recipient row locks it first (as the
 * signing commit does: recipient, envelope, chain); this takes the chain.
 */
export async function assertRowsMatchLayoutInTx(tx: Prisma.TransactionClient, envelopeId: string): Promise<LayoutChecked> {
  await lockEnvelopeChain(tx, envelopeId);
  const events = await tx.auditEvent.findMany({
    where: { envelopeId, type: { in: [...LAYOUT_EVENTS] } },
    orderBy: { seq: 'asc' },
    select: { type: true, actorRecipientId: true, data: true },
  });
  const chain = chainBindings(events);
  if (chain.sent?.everySigningBound) {
    if (chain.sent.unreadable || chain.repeated.length > 0) throw new LayoutBindingError({ event: 'envelope.sent', why: 'unreadable or repeated' });
    const layout = chain.layout;
    if (layout === null || layout === 'unreadable') throw new LayoutBindingError({ why: 'no readable layout' });
    const rows = await storedRows(tx, envelopeId);
    // Where that layout has no `rules`, the routing mode envelope.sent
    // recorded, so the layout this change records does not take on a mode
    // changed with no event.
    const differs = [...layoutDifferences(envelopeLayout(rows), layout), ...routingModeDifference(rows.routingMode, layout, chain.sent)];
    if (differs.length > 0) throw new LayoutBindingError({ differs });
    return { tx, envelopeId, rows };
  }
  return { tx, envelopeId };
}

/** The layout of the rows as stored; the caller holds the chain lock. */
async function storedLayout(tx: Prisma.TransactionClient, envelopeId: string): Promise<EnvelopeLayout> {
  return envelopeLayout(await storedRows(tx, envelopeId));
}

/** The rows a layout is worked out from, as stored; the caller holds the chain lock. */
async function storedRows(tx: Prisma.TransactionClient, envelopeId: string): Promise<LayoutRows> {
  const envelope = await tx.envelope.findUnique({ where: { id: envelopeId }, select: { routingMode: true } });
  if (!envelope) throw new Error('Envelope not found');
  const recipients = await tx.recipient.findMany({
    where: { envelopeId },
    select: { id: true, recipientRole: true, name: true, email: true, signingOrder: true, meta: true },
  });
  const fields = await tx.field.findMany({
    where: { envelopeId },
    select: {
      id: true, recipientId: true, type: true, envelopeItemId: true, page: true, x: true, y: true, w: true, h: true,
      value: true, meta: true, required: true, defaultValue: true,
      attachment: { select: { filename: true, sha256: true, sizeBytes: true } },
    },
  });
  const standing = recipients.filter((r) => !ACTIONABLE_ROLES.includes(r.recipientRole)).map((r) => r.id);
  const signatures = standing.length > 0
    ? await tx.signature.findMany({
        where: { recipientId: { in: standing } },
        select: { recipientId: true, fieldId: true, imagePngBase64: true, typedSignature: true },
      })
    : [];
  return {
    routingMode: envelope.routingMode,
    recipients: recipients.map((r) => ({
      ...r,
      signatures: signatures
        .filter((s) => s.recipientId === r.id)
        .map((s) => ({ fieldId: s.fieldId, imagePngBase64: s.imagePngBase64, typedSignature: s.typedSignature })),
    })),
    fields: fields.map((f) => ({ ...stampedField(f), recipientId: f.recipientId, defaultValue: f.defaultValue ?? null })),
  };
}

/**
 * A replacement or removal would change which fields a recipient who has
 * already signed or been skipped has drawn: refused, nothing written.
 */
export class SettledRuleInputError extends Error {
  readonly code = 'settled_rule_input';
  constructor() {
    super(
      "This recipient's fields decide which fields are shown to a recipient who has already signed or been skipped, so this recipient cannot be replaced, reassigned or removed now. Nothing was changed. Only the sender can change this, by voiding the envelope and sending a corrected copy.",
    );
    this.name = 'SettledRuleInputError';
  }
}

/**
 * Before a replacement or removal of `recipientId` (a correction, or a
 * reassignment) writes anything, in the transaction that checked the rows
 * (`assertRowsMatchLayoutInTx`, chain lock held): refuse it when a condition
 * or formula of a field of a recipient who has signed or been skipped reads
 * a field of theirs, directly or through other fields' rules
 * (fields/visibility.ts `ruleSourceRecipients`). Their NAME and EMAIL fields
 * give their name and email, and a removal takes their fields away, so
 * either would change which of the settled recipient's fields the seal
 * draws: a signing commits to what it showed (audit/binding.ts `shown`), and
 * the seal of the changed rows would be refused, so it is refused here,
 * where the sender can be told. A copy recipient's field counts as settled
 * for every signer (which is why a signer's rule may read it); this keeps
 * it so once someone's signing has read it.
 *
 * The statuses are read after the chain lock, which a signing takes before
 * it works out from the rows what it showed (lifecycle.ts
 * `completeRecipientSigning`): one that committed first is seen here as
 * signed, and one that commits after this works its fields out from the
 * rows this change leaves.
 */
export async function assertNotASettledRuleInputInTx(checked: LayoutChecked, recipientId: string): Promise<void> {
  const { tx, envelopeId } = checked;
  const recipients = await tx.recipient.findMany({ where: { envelopeId }, select: { id: true, signingStatus: true } });
  const settled = new Set(recipients.filter((r) => r.signingStatus === 'SIGNED' || r.signingStatus === 'SKIPPED').map((r) => r.id));
  if (settled.size === 0) return;
  // The rows the layout check read, where it read them (an envelope sent with `binding`).
  const fields = checked.rows?.fields
    ?? await tx.field.findMany({ where: { envelopeId }, select: { id: true, type: true, recipientId: true, meta: true } });
  if (ruleSourceRecipients(fields, settled).has(recipientId)) throw new SettledRuleInputError();
}

/**
 * Before a skip is recorded, with the chain lock held: the rows must give
 * the latest layout in the chain (`assertRowsMatchLayoutInTx`), and the
 * routing condition the skip was decided on must be the one the rows hold,
 * which, where that layout records `routing` (since 2026-12-02), is the one
 * it records. A condition set or changed with no event therefore refuses
 * the skip with `LayoutBindingError`, nothing written, rather than being
 * turned into a signed `recipient.skipped_by_condition`. An envelope sent
 * before bindings has no layout, and its condition is read from the row as
 * before; so is one whose latest layout has no `routing`, after the rest of
 * that layout has been held.
 */
export async function assertSkipMatchesLayoutInTx(
  tx: Prisma.TransactionClient,
  envelopeId: string,
  skip: { recipientId: string; condition: { whenFieldId: string; equals: string } },
): Promise<void> {
  const checked = await assertRowsMatchLayoutInTx(tx, envelopeId);
  if (!checked.rows) return;
  const row = checked.rows.recipients.find((r) => r.id === skip.recipientId);
  const held = row ? routingCondition(row.meta) : null;
  if (!held || held.whenFieldId !== skip.condition.whenFieldId || held.equals !== skip.condition.equals) {
    throw new LayoutBindingError({ recipientId: skip.recipientId, differs: ['routing conditions'], when: 'before the skip' });
  }
}
