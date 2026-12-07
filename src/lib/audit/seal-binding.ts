import {
  ACTIONABLE_ROLES,
  chainBindings,
  envelopeLayout,
  layoutDifferences,
  routingModeDifference,
  shownFieldsDigest,
  signingBinding,
  stampedField,
  titleDigest,
  type ChainBindings,
  type SigningBinding,
  type StampedSignature,
} from './binding';
import {
  fieldCondition,
  fieldsReadDifferentlyBeforeFormulaLimits,
  legacySignerIds,
  resolveEnvelopeFieldStates,
  type FieldStates,
} from '../fields/visibility';

/**
 * The seal's reconciliation of the rows it is about to stamp with the audit
 * chain (see binding.ts for what the chain commits to). Run before the org
 * key signs a manifest, for a first seal and for a re-seal of a COMPLETED
 * envelope alike; a difference throws `SealBindingError` and nothing is
 * signed.
 *
 * What is held to the chain, in both directions (from the rows to the
 * events, and from the events to the rows, so that changing a row's status
 * takes it out of neither):
 *  - every SIGNED recipient has a `recipient.signed` event; where that event
 *    carries a binding, the recipient's name, email and `signedAt`, every
 *    field of theirs as the seal reads it and their signature rows must give
 *    the same digests;
 *  - where that event records `shown` (a signing since 2026-12-02), the
 *    fields of theirs that the field rules show, worked out from the rows
 *    as the render will work them out (fields/visibility.ts), must be the
 *    ones it records: the render draws nothing else of theirs, and the
 *    rules read rows a later change could otherwise have moved (another
 *    recipient's name, a field taken away, a turn or the routing mode);
 *  - where that event records no `shown` (a signing before 2026-12-02)
 *    but does record the field rules (`visibility`), none of their fields
 *    with a condition may rest on a formula the 2026-12-02 release reads
 *    differently (fields/visibility.ts
 *    `fieldsReadDifferentlyBeforeFormulaLimits`): the seal would work out
 *    by today's reading what the signing showed by the earlier one, and
 *    nothing records which it was, so it refuses
 *    (`SealedUnderEarlierFormulaReadingError`) rather than draw a field the
 *    signer was not shown or leave out one they filled. Every other such
 *    signing reads alike under both, and is drawn as before;
 *  - likewise a SKIPPED recipient and its `recipient.skipped_by_condition`;
 *  - every recipient the chain records a signing of is still there as
 *    SIGNED, and every one it records a skip of as SKIPPED;
 *  - each item's canonical copy, in order, is the one `envelope.sent` lists;
 *  - the chain commits once to each recipient's signing or skip, and once
 *    to the send: a second one is refused, not read as replacing the first
 *    (`ChainBindings.repeated`; the append refuses to record one too).
 * On an envelope whose `envelope.sent` carries `binding` (sent since
 * bindings), also everything else the seal draws:
 *  - a SIGNED or SKIPPED recipient whose event carries no binding is
 *    refused, and so, once the envelope is COMPLETED, is a recipient with a
 *    signing role who is neither;
 *  - the recipients (ids, roles, names, emails), every field's place, and
 *    the content of fields that belong to no signing recipient must give the
 *    digests of the latest `layout` in the chain; the title must be the one
 *    sent. So no row is stamped that neither a signer's binding nor the
 *    layout covers;
 *  - where that layout records `rules` (since 2026-11-29), the routing mode,
 *    every recipient's signing order and every field's default must give
 *    it too: they decide which fields are drawn (fields/visibility.ts), and
 *    a seal of rows changed since would otherwise draw a field its signer
 *    was not shown, or leave out one they filled. A layout recorded before
 *    has no `rules`: its routing mode is held to the one `envelope.sent`
 *    recorded (every send has), and its signing order and field defaults,
 *    which nothing recorded, are sealed as they are, as before;
 *  - where that layout records `routing` (since 2026-12-02), every
 *    recipient's routing condition must give it too: it decided who was
 *    skipped. A layout recorded before has none, and its conditions are
 *    sealed as they are, as before.
 *
 * What cannot be: a signing recorded before bindings existed committed to
 * nothing, so its rows are sealed as they are, as before, and an envelope
 * sent before bindings has no layout to hold the rest to. And the events
 * are read as stored: someone who can also
 * rewrite an audit row (the table refuses UPDATE by trigger) gets a seal
 * whose manifest then fails chain verification at that event.
 */
export const SEAL_BINDING_MESSAGE =
  "what this envelope stores is not what its audit trail recorded when it was sent and signed (a signer's entries, signature, name or email, a recipient, a field, or a document)";

export class SealBindingError extends Error {
  readonly code = 'seal_binding';
  constructor(
    /** Which kind of row disagrees with the chain. */
    readonly subject: 'recipient' | 'document' | 'envelope' | 'chain',
    /** Ids and fixed words for the log; never a value. */
    readonly detail: Record<string, unknown>,
  ) {
    super(`The seal was refused: ${SEAL_BINDING_MESSAGE}`);
    this.name = 'SealBindingError';
  }
}

/**
 * The sender's text for `SealedUnderEarlierFormulaReadingError`: the seal is
 * refused for good, but nothing stored was changed.
 */
export const SEALED_UNDER_EARLIER_FORMULA_READING_MESSAGE =
  'a signer signed before 2026-12-02 under a condition that rests on a formula read differently since then (one nested more than 100 deep, longer than the formula limit, or in an envelope over the formula text limit), so which fields they were shown cannot be told';

/**
 * A signing recorded before 2026-12-02, without `shown`, whose conditions
 * rest on a formula that release reads differently (`assertRecipientsMatchChain`).
 */
export class SealedUnderEarlierFormulaReadingError extends SealBindingError {
  constructor(recipientId: string) {
    super('recipient', { recipientId, event: 'recipient.signed', why: 'signed under the formula reading before 2026-12-02' });
    this.message = `The seal was refused: ${SEALED_UNDER_EARLIER_FORMULA_READING_MESSAGE}`;
    this.name = 'SealedUnderEarlierFormulaReadingError';
  }
}

type FieldRow = Parameters<typeof stampedField>[0] & { recipientId: string; defaultValue?: string | null };

export interface BindingSource {
  items: ReadonlyArray<{ id: string }>;
  title: string;
  /** The envelope's status; the seal passes it, and a COMPLETED one has no recipient still to sign. */
  status?: string;
  /** Read as the render reads it (seal-render.ts): SEQUENTIAL when absent. */
  routingMode?: string;
  recipients: ReadonlyArray<{
    id: string; name: string; email: string; recipientRole: string; signingStatus: string; signedAt: Date | null;
    /** Read as the field rules read it (fields/visibility.ts): 0 when absent. */
    signingOrder?: number;
    /** The row's `meta`, which holds its routing condition (absent: none). */
    meta?: unknown;
    signatures: ReadonlyArray<StampedSignature>;
  }>;
  fields: ReadonlyArray<FieldRow>;
  auditEvents: ReadonlyArray<{ type: string; actorRecipientId: string | null; data: unknown }>;
}

function readChain(env: BindingSource): ChainBindings {
  const chain = chainBindings(env.auditEvents);
  if (chain.sent?.unreadable) throw new SealBindingError('chain', { event: 'envelope.sent', why: 'unreadable binding' });
  // A second signing or skip of one recipient, or a second send: which of
  // the two commitments would the rows be held to? Neither is believed.
  const repeated = chain.repeated[0];
  if (repeated) {
    throw new SealBindingError('chain', repeated.event === 'envelope.sent'
      ? { event: 'envelope.sent', why: 'recorded more than once' }
      : { recipientId: repeated.recipientId, why: 'signed or skipped more than once' });
  }
  return chain;
}

/** Hold every signed or skipped recipient's rows to the event that recorded them. */
export function assertRecipientsMatchChain(env: BindingSource): void {
  const chain = readChain(env);
  const strict = chain.sent?.everySigningBound === true;
  // Which fields are shown, worked out once, only if a signing recorded it.
  let states: FieldStates | null = null;
  const shownStates = () => (states ??= sealFieldStates(env));
  // Which fields the formula reading before 2026-12-02 may have shown
  // otherwise, worked out once, only if a signing from then needs it.
  let readDifferently: Set<string> | null = null;
  const readDifferentlyBefore = () => (readDifferently ??= fieldsReadDifferentlyBeforeFormulaLimits(sealedFields(env)));
  let legacy: Set<string> | null = null;
  const legacySigners = () => (legacy ??= legacySignerIds(env.recipients, env.auditEvents));
  for (const r of env.recipients) {
    const signed = r.signingStatus === 'SIGNED';
    if (!signed && r.signingStatus !== 'SKIPPED') continue;
    const events = signed ? chain.signed : chain.skipped;
    const event = signed ? 'recipient.signed' : 'recipient.skipped_by_condition';
    // A signature the chain never recorded is not sealed, whenever the envelope was sent.
    if (signed && !events.has(r.id)) throw new SealBindingError('recipient', { recipientId: r.id, why: `no ${event} event` });
    const bound = events.get(r.id) ?? null;
    if (bound === 'unreadable') throw new SealBindingError('chain', { recipientId: r.id, event, why: 'unreadable binding' });
    // A signing under the field rules that did not record what it showed
    // (before 2026-12-02): drawn by today's reading only where the earlier
    // one reads alike. (One without the rules' marker keeps the earlier rule,
    // which reads no formula: fields/visibility.ts.)
    if (signed && (bound === null || bound.shown === undefined) && !legacySigners().has(r.id)
        && sealedFields(env).some((f) => f.recipientId === r.id && fieldCondition(f.meta) && readDifferentlyBefore().has(f.id))) {
      throw new SealedUnderEarlierFormulaReadingError(r.id);
    }
    if (bound === null) {
      if (strict) throw new SealBindingError('recipient', { recipientId: r.id, why: `${event} carries no binding` });
      continue;
    }
    const stored: SigningBinding = signingBinding({
      name: r.name,
      email: r.email,
      signedAt: signed ? r.signedAt : null,
      fields: env.fields.filter((f) => f.recipientId === r.id).map(stampedField),
      signatures: r.signatures,
    });
    const differs = [
      ...(stored.signer !== bound.signer ? ['name or email'] : []),
      ...(signed && stored.signedAt !== bound.signedAt ? ['signedAt'] : []),
      ...(stored.content !== bound.content ? ['fields or signature'] : []),
      // A signing recorded before `shown` existed is drawn by the rules as they read the rows now, as before.
      ...(signed && bound.shown !== undefined && shownDigestOf(env, r.id, shownStates()) !== bound.shown ? ['fields shown'] : []),
    ];
    if (differs.length > 0) throw new SealBindingError('recipient', { recipientId: r.id, event, differs });
  }

  // The other direction: a row whose status was changed is not looked at
  // above, so each signing and skip the chain records must still find its
  // recipient, in that state. (A recipient signs or is skipped once, and
  // nothing takes either back.) Only a signing from before bindings may
  // have lost its row; one that is there must still be SIGNED.
  const rows = new Map(env.recipients.map((r) => [r.id, r]));
  for (const [events, status, event] of [
    [chain.signed, 'SIGNED', 'recipient.signed'],
    [chain.skipped, 'SKIPPED', 'recipient.skipped_by_condition'],
  ] as const) {
    for (const [id, bound] of events) {
      if (status === 'SKIPPED' && chain.signed.has(id)) continue;
      const row = rows.get(id);
      if (!row) {
        if (bound !== null) throw new SealBindingError('recipient', { recipientId: id, event, why: 'no recipient row' });
        continue;
      }
      if (row.signingStatus !== status) {
        throw new SealBindingError('recipient', { recipientId: id, event, why: `row is ${row.signingStatus}` });
      }
    }
  }

  if (!strict) return;
  // Everything else the seal draws: held to the latest layout in the chain.
  // On a COMPLETED envelope nobody with a signing role is still to sign. (On
  // one still open, a signer the sender added a moment ago may be: that is
  // for the completion claim to see, which then seals nothing, and is no
  // fault of the rows. Such a recipient has no fields: none are added after
  // send, and the field digest below would show one that was.)
  if (env.status === 'COMPLETED') {
    for (const r of env.recipients) {
      if (ACTIONABLE_ROLES.includes(r.recipientRole) && r.signingStatus !== 'SIGNED' && r.signingStatus !== 'SKIPPED') {
        throw new SealBindingError('recipient', { recipientId: r.id, why: `a ${r.recipientRole} who neither signed nor was skipped` });
      }
    }
  }
  const layout = chain.layout;
  if (layout === null || layout === 'unreadable') throw new SealBindingError('chain', { why: 'no readable layout' });
  // What decides which fields are drawn is held too, where the layout
  // records it (`rules`, since 2026-11-29), with the values the render will
  // read: an absent routing mode is drawn as SEQUENTIAL and an absent turn
  // as 0, so they are digested as such.
  const routingMode = env.routingMode ?? 'SEQUENTIAL';
  const stored = envelopeLayout({
    routingMode,
    recipients: env.recipients.map((r) => ({ ...r, signingOrder: r.signingOrder ?? 0 })),
    fields: env.fields.map((f) => ({ ...stampedField(f), recipientId: f.recipientId, defaultValue: f.defaultValue ?? null })),
  });
  const differs = [
    ...layoutDifferences(stored, layout),
    // A layout recorded before `rules`: the mode envelope.sent recorded.
    ...routingModeDifference(routingMode, layout, chain.sent),
    ...(titleDigest(env.title) !== chain.sent?.title ? ['title'] : []),
  ];
  if (differs.length > 0) throw new SealBindingError('envelope', { differs });
}

/**
 * Which fields the render will draw (seal-render.ts `shownFields`), from the
 * same rows and with the same reading: a recipient whose signing recorded no
 * field rules (`legacySignerIds`) keeps the rule they signed under, an
 * absent routing mode is SEQUENTIAL.
 */
function sealFieldStates(env: BindingSource): FieldStates {
  const legacy = legacySignerIds(env.recipients, env.auditEvents);
  // The render's reading (`resolveEnvelopeFieldStates`), over the fields it
  // is handed: with them, whether the envelope's formulas are read at all.
  return resolveEnvelopeFieldStates({
    fields: sealedFields(env).map((f) => ({
      id: f.id, type: f.type, recipientId: f.recipientId, meta: f.meta, value: f.value, defaultValue: f.defaultValue,
    })),
    recipients: env.recipients.map((r) => ({
      id: r.id, name: r.name, email: r.email, recipientRole: r.recipientRole, signingOrder: r.signingOrder,
      legacy: legacy.has(r.id),
    })),
    routingMode: env.routingMode ?? 'SEQUENTIAL',
  });
}

/** The fields the render is handed: those of the envelope's items (pdf/seal.ts). */
function sealedFields(env: BindingSource): FieldRow[] {
  const items = new Set(env.items.map((i) => i.id));
  return env.fields.filter((f) => items.has(f.envelopeItemId));
}

/**
 * `shownFieldsDigest` of the fields of `recipientId` that `states` shows. A
 * field the render is not handed (on no item of the envelope) is drawn by
 * nobody, so it counts as not shown.
 */
function shownDigestOf(env: BindingSource, recipientId: string, states: FieldStates): string {
  const items = new Set(env.items.map((i) => i.id));
  return shownFieldsDigest(env.fields
    .filter((f) => f.recipientId === recipientId && items.has(f.envelopeItemId) && states.isVisible(f.id))
    .map((f) => f.id));
}

/** Hold the canonical copies about to be sealed, in item order, to the ones `envelope.sent` recorded. */
export function assertDocumentsMatchChain(env: BindingSource, canonical: ReadonlyArray<{ sha256: string }>): void {
  const sent = readChain(env).sent;
  // Sent before the event listed its documents: nothing was recorded to hold them to.
  if (!sent || sent.documents === null) return;
  if (sent.documents.length !== env.items.length) {
    throw new SealBindingError('document', { why: 'item count', sent: sent.documents.length, stored: env.items.length });
  }
  for (const [i, item] of env.items.entries()) {
    const recorded = sent.documents[i]!;
    if (recorded.itemId !== item.id) throw new SealBindingError('document', { itemId: item.id, why: 'item order' });
    if (recorded.canonicalSha256 !== canonical[i]?.sha256) {
      throw new SealBindingError('document', { itemId: item.id, why: 'canonical copy' });
    }
  }
}
