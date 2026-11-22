import {
  chainBindings,
  signingBinding,
  stampedField,
  type ChainBindings,
  type SigningBinding,
  type StampedSignature,
} from './binding';

/**
 * The seal's reconciliation of the rows it is about to stamp with the audit
 * chain (see binding.ts for what the chain commits to). Run before the org
 * key signs a manifest, for a first seal and for a re-seal of a COMPLETED
 * envelope alike; a difference throws `SealBindingError` and nothing is
 * signed.
 *
 * What is held to the chain:
 *  - every SIGNED recipient has a `recipient.signed` event; where that event
 *    carries a binding, the recipient's name, email and `signedAt`, every
 *    field of theirs as the seal reads it and their signature rows must give
 *    the same digests;
 *  - likewise a SKIPPED recipient and its `recipient.skipped_by_condition`;
 *  - on an envelope whose `envelope.sent` says every signing is bound, a
 *    SIGNED or SKIPPED recipient whose event carries no binding is refused;
 *  - each item's canonical copy, in order, is the one `envelope.sent` lists.
 *
 * What cannot be: a signing recorded before bindings existed committed to
 * nothing, so its rows are sealed as they are, as before. Fields assigned to
 * a recipient who neither signs nor is skipped (a copy recipient) are bound
 * by no event. And the events are read as stored: someone who can also
 * rewrite an audit row (the table refuses UPDATE by trigger) gets a seal
 * whose manifest then fails chain verification at that event.
 */
export const SEAL_BINDING_MESSAGE =
  "what this envelope stores is not what its audit trail recorded when it was sent and signed (a signer's entries, signature, name or email, or a document)";

export class SealBindingError extends Error {
  readonly code = 'seal_binding';
  constructor(
    /** Which kind of row disagrees with the chain. */
    readonly subject: 'recipient' | 'document' | 'chain',
    /** Ids and fixed words for the log; never a value. */
    readonly detail: Record<string, unknown>,
  ) {
    super(`The seal was refused: ${SEAL_BINDING_MESSAGE}`);
    this.name = 'SealBindingError';
  }
}

type FieldRow = Parameters<typeof stampedField>[0] & { recipientId: string };

export interface BindingSource {
  items: ReadonlyArray<{ id: string }>;
  recipients: ReadonlyArray<{
    id: string; name: string; email: string; signingStatus: string; signedAt: Date | null;
    signatures: ReadonlyArray<StampedSignature>;
  }>;
  fields: ReadonlyArray<FieldRow>;
  auditEvents: ReadonlyArray<{ type: string; actorRecipientId: string | null; data: unknown }>;
}

function readChain(env: BindingSource): ChainBindings {
  const chain = chainBindings(env.auditEvents);
  if (chain.sent?.unreadable) throw new SealBindingError('chain', { event: 'envelope.sent', why: 'unreadable binding' });
  return chain;
}

/** Hold every signed or skipped recipient's rows to the event that recorded them. */
export function assertRecipientsMatchChain(env: BindingSource): void {
  const chain = readChain(env);
  const strict = chain.sent?.everySigningBound === true;
  for (const r of env.recipients) {
    const signed = r.signingStatus === 'SIGNED';
    if (!signed && r.signingStatus !== 'SKIPPED') continue;
    const events = signed ? chain.signed : chain.skipped;
    const event = signed ? 'recipient.signed' : 'recipient.skipped_by_condition';
    // A signature the chain never recorded is not sealed, whenever the envelope was sent.
    if (signed && !events.has(r.id)) throw new SealBindingError('recipient', { recipientId: r.id, why: `no ${event} event` });
    const bound = events.get(r.id) ?? null;
    if (bound === 'unreadable') throw new SealBindingError('chain', { recipientId: r.id, event, why: 'unreadable binding' });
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
    ];
    if (differs.length > 0) throw new SealBindingError('recipient', { recipientId: r.id, event, differs });
  }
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
