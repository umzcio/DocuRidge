import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { PDFContext } from 'pdf-lib';
import { prisma } from '../prisma';
import {
  CanonicalIntegrityError,
  CanonicalUnavailableError,
  canonicalPdfSize,
  readCanonicalPdf,
  stageSealedPdf,
  type StagedSealedPdf,
} from '../storage';
import { CanonicalCheckDeferredError, CanonicalCopyFaultSealError, CanonicalSealSourceError } from './seal-errors';
import {
  commitWithEnvelopeEvents,
  prepareEnvelopeEvent,
  type AppendedEnvelopeEvent,
  type PreparedEnvelopeEvent,
} from '../audit/envelope';
import { SealBindingError, assertDocumentsMatchChain, assertRecipientsMatchChain } from '../audit/seal-binding';
import { chainBindings } from '../audit/binding';
import { attachmentUploader } from '../envelopes/attachment-holder';
import { auditEventTime, manifestContentHash } from '../audit/canonical';
import { childLogger } from '../logger';
import { getOrCreateOrgKey, signHex } from '../crypto/org-key';
import { getOrCreateOrgPqKey, type OrgPqKey } from '../crypto/org-pq-key';
import { ML_DSA_65, signManifestHash } from '../crypto/ml-dsa';
import { PdfWorkerError, pdfWorkerQueueMs, runPdfJob } from '../pdf-worker/runner';
import { ResidentBytesBusyError, reserveResidentBytes, type ResidentBytesLease } from '../resident-bytes';
import { COPY_CHECKS_VERSION, FIRST_FLATTENED_CANONICAL_VERSION } from './canonical-result';
import {
  CanonicalCopyFaultError,
  CanonicalRefusedError,
  copyChecksCurrent,
  ensureCanonicalChecked,
  type CanonicalDocument,
} from './canonical-source';
import { CURRENT_SEALED_CONTENT_DIGEST_VERSION, type SealedContentDigest } from './content-digest';
import { QpdfMissingError } from './decrypt';
import { PdfComplexityError, assertEnvelopeItemCount, getEnvelopeSealLimits, type PdfSealCost } from './seal-limits';
import { getSealImagePixelLimit, sealImageDeclaredPixels, sealImageSet } from '../signing/signature-image';
import { legacySignerIds } from '../fields/visibility';
import { undrawnFieldIds } from '../fields/sender-content';
import type {
  AuditPageData,
  SealJobOutput,
  SealRenderField,
  SealRenderInput,
  SealRenderWarning,
  SealRenderWarningKind,
} from './seal-render';

const log = childLogger({ module: 'pdf-seal' });

/**
 * A sealed document built in memory and not yet stored anywhere: the output
 * of `buildSealedEnvelope`, the input of `persistSealedEnvelope`.
 */
export interface SealedBuild {
  envelopeId: string;
  orgId: string;
  bytes: Buffer;
  sha256: string;
  manifest: Record<string, unknown>;
  manifestSignature: string;
  chainHeadHash: string;
  signedByKeyId: string;
  /** The org's ML-DSA-65 key, whose signature the manifest carries beside the Ed25519 one. */
  signedByPqKeyId: string;
  sourceDocumentCount: number;
  /**
   * The recipients exactly as the manifest and audit page record them, so a
   * caller can check, under the envelope's row lock, that nothing the seal
   * describes changed after the build read it.
   */
  recipients: SealedRecipient[];
  /**
   * Built with `completion`: the `envelope.completed` event the seal ends
   * with, which the completion claim must store exactly as is.
   */
  completionEvent?: PreparedEnvelopeEvent;
  /**
   * Give back the room `bytes` holds in the process-wide budget on PDF
   * bytes in memory (resident-bytes.ts). `persistSealedEnvelope` calls it
   * once it has written the file or failed to; a caller that drops a build
   * without persisting it (a claim lost or gone stale) calls it then.
   * Idempotent. Absent on a build that holds no room (a test's).
   */
  release?: () => void;
}

export interface SealedRecipient {
  id: string;
  name: string;
  email: string;
  role: string;
  signingOrder: number;
  signingStatus: string;
  signedAt: string | null;
}

/** PDF worker limits for one build, tighter than the configured defaults. */
export interface SealWorkerLimits {
  /** Job wall-clock limit (default PDF_JOB_TIMEOUT_SEAL_MS). */
  timeoutMs?: number;
  /** Longest wait for a free worker (default PDF_WORKER_QUEUE_MS). */
  queueMs?: number;
}

/**
 * Build an envelope's sealed PDF, without side effects.
 *
 *   - Copies the pages of each document's canonical copy (canonical-source.ts:
 *     the file its signers were shown) into a single output PDF, in the
 *     order the user uploaded them, stamps fields onto each, then appends a
 *     human-readable audit page and embeds a signed JSON manifest as a PDF
 *     attachment. A document with no canonical copy yet is canonicalized
 *     first (see `checkedSealSource`).
 *   - Document hashes (the SHA-256 of each uploaded file and of its
 *     canonical copy) are recorded in the manifest, plus the chain head, so
 *     a verifier can confirm the seal bound the exact inputs. The manifest
 *     also carries a per-page digest of the rendered output (see
 *     content-digest.ts), so a verifier can detect tampering with the sealed
 *     document's body, not just its inputs.
 *
 * The rendering runs in the PDF worker (`'seal'` job, seal-render.ts): this
 * process reads the envelope and its canonical copies, the child parses,
 * copies, stamps and digests them, and asks back exactly once for the
 * manifest, which is built and signed here, so the org key never reaches the
 * process that parses untrusted PDFs. A worker failure (`busy`, `timeout`,
 * `out_of_memory`, `crashed`, `unavailable`) rejects with `PdfWorkerError`.
 *
 * This is the expensive, failure-prone half of sealing (canonicalizing a
 * legacy document, parsing and copying the canonical copies under the
 * seal-limits.ts caps), so it writes nothing of its own: no sealed file, no
 * row, no audit event. (Canonicalizing stores the document's canonical copy,
 * as sending or showing it would have.) Completion runs it BEFORE it
 * claims the envelope and throws the result away if the claim loses; see
 * `persistSealedEnvelope` for the other half.
 *
 * The sealed audit chain always ends with `envelope.completed`. For an
 * envelope that is not completed yet, pass `completion`: the event the claim
 * will record is computed here (hashed and signed after the current chain
 * head, `createdAt` = `completedAt`) and sealed into the manifest, the Events
 * page and the chain head; the claim then stores exactly that event, and
 * only while the chain head is still the one it follows (`completionEvent`).
 * Without `completion` (a COMPLETED envelope), the stored chain already ends
 * with that event, so either path seals identical evidence.
 */
export async function buildSealedEnvelope(args: {
  envelopeId: string;
  completion?: {
    completedAt: Date;
    actor: { ipAddress?: string | null; userAgent?: string | null; actorUserId?: string | null };
  };
  /** Tighter worker limits (completion's fenced attempt, which audit appends wait for). */
  worker?: SealWorkerLimits;
}): Promise<SealedBuild> {
  // The rows about to be stamped are held to what the chain recorded
  // (audit/seal-binding.ts) before anything is rendered or signed: they are
  // ordinary, writable data, and the org key must not sign what was changed
  // since. The same on every path: a first seal, a retry, a re-seal of a
  // COMPLETED envelope whose sealed document is gone.
  //
  // The rows and the events are separate reads, so a change that commits
  // between them (a correction, with the event that records it) can make
  // one read disagree with itself. A mismatch is therefore read a second
  // time before it is believed: rows that really were changed behind the
  // chain's back fail both times.
  let env = await loadEnvelopeToSeal(args.envelopeId);
  try {
    assertRecipientsMatchChain(env);
  } catch (err) {
    if (!(err instanceof SealBindingError)) throw err;
    env = await loadEnvelopeToSeal(args.envelopeId);
    try {
      assertRecipientsMatchChain(env);
    } catch (again) {
      if (again instanceof SealBindingError) logSealRefusal(env.id, again);
      throw again;
    }
  }
  const orgKey = await getOrCreateOrgKey(env.orgId);
  const pqKey = await getOrCreateOrgPqKey(env.orgId);
  const head = env.auditEvents[env.auditEvents.length - 1];
  const completionEvent = args.completion
    ? await prepareEnvelopeEvent({
        key: orgKey,
        prior: head ? { seq: head.seq, eventHash: head.eventHash } : null,
        createdAt: args.completion.completedAt,
        event: { envelopeId: env.id, type: 'envelope.completed', ...args.completion.actor },
      })
    : undefined;
  const auditEvents = completionEvent ? [...env.auditEvents, completionEvent] : env.auditEvents;
  // What the seal records: the manifest, the Events page and the chain head.
  // The sender and organisation as `envelope.sent` recorded them (an
  // envelope sent since bindings): what was sent, not what a profile or an
  // organisation row says today, so neither a rename nor an edited row
  // changes the sealed audit page.
  const shown = chainBindings(env.auditEvents).sent?.shown ?? null;
  const sealedEnv = {
    ...env,
    ...(shown ? { createdBy: shown.sender ? { ...env.createdBy, ...shown.sender } : null, org: { ...env.org, name: shown.org ?? '' } } : {}),
    completedAt: args.completion?.completedAt ?? env.completedAt ?? null,
    auditEvents,
  };

  // Refuse an envelope with too many documents before reading any of them
  // (the render checks again, with the per-document and envelope-wide caps).
  assertEnvelopeItemCount(env.items.length);
  // Each document's canonical copy, made or checked first where it needs
  // that (each in a job and a reservation of its own, before this build
  // holds anything), and none of their bytes read yet.
  const sources = await checkedSealSources(sealedEnv.items);
  const documents = sources.map((source) => source.document);
  // And the documents to the ones `envelope.sent` lists (an item's list and
  // its sent event do not change after send, so this needs no second read).
  try {
    assertDocumentsMatchChain(env, documents);
  } catch (err) {
    if (err instanceof SealBindingError) logSealRefusal(env.id, err);
    throw err;
  }
  // Admitted before a byte is read: the copies and the sealed file the
  // build will hold count against the process-wide budget on PDF bytes in
  // memory (resident-bytes.ts), and one that finds no room within its wait
  // is a busy worker, having read nothing. The wait for room and the wait
  // for a worker share the one wait the build is given.
  const queueMs = args.worker?.queueMs ?? pdfWorkerQueueMs();
  const waitUntil = Date.now() + queueMs;
  const held = await admitSealBuild(env.orgId, sources, sealImageSet(env.recipients, env.fields), auditChainBytes(auditEvents), queueMs);
  let built: SealedBuild;
  try {
    const input = await sealRenderInput(sealedEnv, sources);
    const signer = manifestSigner(sealedEnv, orgKey, pqKey, documents);
    let output: unknown;
    try {
      output = await runPdfJob('seal', input, {
        ...args.worker,
        queueMs: Math.max(1, waitUntil - Date.now()),
        caller: env.orgId,
        onRequest: signer.onRequest,
      });
    } catch (err) {
      throw signer.failure(err);
    }
    // What came back is held too, beside the copies until they are dropped
    // with the input below: counted whatever its size, never waited for.
    const sealed = output && typeof output === 'object' ? (output as { bytes?: unknown }).bytes : undefined;
    if (sealed instanceof Uint8Array) held.resize(held.sources + sealed.byteLength);
    const signed = signer.result();
    const result = signed ? parseSealJobOutput(output, input, env.id) : null;
    if (!signed || !result) {
      throw workerProtocolError(env.id, signed ? 'malformed seal job output' : 'the seal job finished without a signed manifest');
    }
    // The file must carry exactly the manifest this process signed, as the
    // attachment stream pdf-lib writes for it. Checked on the bytes, without
    // parsing them here.
    if (!containsAttachedManifest(result.bytes, signed.manifestBytes)) {
      log.error(
        { envelopeId: env.id, manifestSha256: signed.manifest.manifestSha256, bytes: result.bytes.byteLength },
        'sealed PDF from the worker does not carry the signed manifest',
      );
      throw new PdfWorkerError('crashed');
    }
    for (const warning of result.warnings) {
      log.error({ envelopeId: env.id, recipientId: warning.recipientId, fieldType: warning.fieldType }, WARNING_MESSAGES[warning.kind]);
    }

    const bytes = Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
    // From here on the build holds the sealed file alone, until the caller
    // stores it or drops it (`release`).
    held.resize(bytes.byteLength);
    built = {
      envelopeId: env.id,
      orgId: env.orgId,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      manifest: signed.manifest,
      manifestSignature: signed.manifestSignature,
      chainHeadHash: auditEvents[auditEvents.length - 1]?.eventHash ?? '0'.repeat(64),
      completionEvent,
      signedByKeyId: orgKey.keyId,
      signedByPqKeyId: pqKey.keyId,
      sourceDocumentCount: env.items.length,
      recipients: signed.recipients,
      release: () => held.release(),
    };
  } catch (err) {
    held.release();
    throw err;
  }
  return built;
}

/** The envelope with every row the seal stamps or lists, and its audit chain. */
async function loadEnvelopeToSeal(envelopeId: string) {
  const env = await prisma.envelope.findUnique({
    where: { id: envelopeId },
    include: {
      org: true,
      createdBy: true,
      items: { include: { documentFile: true }, orderBy: { order: 'asc' } },
      recipients: { orderBy: { signingOrder: 'asc' }, include: { signatures: true } },
      fields: { include: { attachment: true, recipient: { select: { name: true, email: true } } } },
      auditEvents: { orderBy: { seq: 'asc' } },
    },
  });
  if (!env) throw new Error('Envelope not found for sealing');
  return env;
}

/** Ids and fixed words only (`SealBindingError.detail`): never a stored value. */
function logSealRefusal(envelopeId: string, err: SealBindingError): void {
  log.error({ envelopeId, subject: err.subject, ...err.detail }, 'seal refused: stored rows do not match the audit chain');
}

/** The parts of the loaded envelope the render input is made from. */
interface SealSource {
  id: string;
  title: string;
  org: { name: string; defaultFieldFont?: string | null } | null;
  createdBy: { name: string | null; email: string | null } | null;
  items: Array<{
    id: string; title: string; documentFileId: string;
    documentFile: {
      sha256: string; canonicalSha256?: string | null; canonicalVersion?: number | null; canonicalSealCost?: Prisma.JsonValue | null;
    };
  }>;
  /** Decides, with each recipient's role and turn, whose fields a condition may read (fields/visibility.ts). */
  routingMode?: string;
  recipients: Array<{
    id: string; name: string; email: string; signingStatus: string; signedAt: Date | null;
    recipientRole?: string; signingOrder?: number;
    signatures: Array<{ imagePngBase64: string | null; typedSignature: string | null; fieldId: string | null }>;
  }>;
  fields: Array<{
    id: string; type: string; envelopeItemId: string; page: number; recipientId: string;
    x: { toString(): string } | number; y: { toString(): string } | number;
    w: { toString(): string } | number; h: { toString(): string } | number;
    value: string | null; meta?: unknown; required?: boolean; defaultValue?: string | null;
    recipient: { name: string } | null;
    attachment: { filename: string; sha256: string; sizeBytes: number } | null;
  }>;
  auditEvents: Array<{
    createdAt: Date; type: string; actorEmail: string | null; actorName: string | null;
    /**
     * Read for `recipient.signed` (whether the signing recorded the field rules
     * it was checked under) and for who supplied each attachment (`attachmentUploader`).
     */
    actorRecipientId?: string | null; data?: unknown;
  }>;
}

/**
 * One item's canonical copy, made now if its row has none, and checked now
 * in a job of its own if an earlier canonicalizer wrote it
 * (`ensureCanonicalChecked`). Checking each older copy apart, and recording
 * the ones that pass, is what keeps a sent envelope of several such
 * documents sealable: inside the one seal job their checks ran past its
 * time limit together, on every retry; apart, each has a limit of its own
 * and a retry takes up where the last attempt stopped. The copy's bytes are
 * not read here, only its size: `readSealSource` reads them once the build
 * is admitted (`admitSealBuild`).
 *
 * A document the canonicalizer refuses, or whose copy is missing or is not
 * the bytes its row names, fails the seal as a document to replace:
 * `CanonicalSealSourceError` (a SealedContentStructureError) naming it,
 * which completion records as not retryable, with the title in the sender's
 * text. Never anything else in its place: the uploaded
 * original is not sealed. A busy, unavailable or crashed worker propagates as
 * `PdfWorkerError`, which completion leaves retryable; so does a missing qpdf
 * (a legacy encrypted upload), as `unavailable`: the deployment's fault, not
 * the document's.
 */
async function checkedSealSource(item: SealSource['items'][number]): Promise<SealSourceCopy> {
  try {
    // For the seal: the check (or the making of a missing copy) runs in the
    // worker slot and the room kept for seals, not behind uploads. A row with
    // no copy reaches its seal only from before canonical copies existed (the
    // signing page makes one on first view): its signers were shown the
    // upload, so its copy is made the version 6 way, never flattened here
    // (canonical-source.ts, `legacy`).
    const { document, rechecked } = await ensureCanonicalChecked(item.documentFileId, { forSeal: true, legacy: true });
    return { item, document, rechecked, sizeBytes: await canonicalPdfSize(document) };
  } catch (err) {
    throw sealSourceError(item, err);
  }
}

/** Every item's `checkedSealSource`, in item order, one after another. */
async function checkedSealSources(items: SealSource['items']): Promise<SealSourceCopy[]> {
  const sources: SealSourceCopy[] = [];
  for (const item of items) sources.push(await checkedSealSource(item));
  return sources;
}

/** A checked copy's bytes, read from storage and checked against its row (`readCanonicalPdf`). */
async function readSealSource(source: SealSourceCopy): Promise<Buffer> {
  try {
    return await readCanonicalPdf(source.document);
  } catch (err) {
    throw sealSourceError(source.item, err);
  }
}

/** What a failure to make, check or read one item's copy fails the seal with (see `checkedSealSource`). */
function sealSourceError(item: SealSource['items'][number], err: unknown): unknown {
  // A copy an earlier version wrote that this version's checks refuse:
  // permanent, and the sender is told which document and what to do.
  if (err instanceof CanonicalCopyFaultError) return new CanonicalCopyFaultSealError(item.title, err.fault);
  // Its check gave no verdict and is waiting to be run again: retryable as
  // any worker failure is, and with the title, so the sender is told which
  // document and when.
  if (err instanceof CanonicalCheckDeferredError) return err.withTitle(item.title);
  // What is stored was judged: the canonicalizer's refusal of the document,
  // or a copy that is not the bytes its row names.
  if (err instanceof CanonicalIntegrityError) {
    log.error({ documentFileId: item.documentFileId }, 'canonical copy does not match its record');
    return new CanonicalSealSourceError(item.title, 'judged');
  }
  if (err instanceof CanonicalRefusedError) return new CanonicalSealSourceError(item.title, 'judged');
  // Nothing was judged: the copy could not be read, or made and written,
  // this time (a missing or unreadable file, an I/O error, a full disk).
  // A retry once the fault has cleared can succeed, so it must stay on offer.
  if (err instanceof CanonicalUnavailableError) return new CanonicalSealSourceError(item.title, 'unavailable');
  if (err instanceof QpdfMissingError) return new PdfWorkerError('unavailable');
  return err;
}

/** One item's checked canonical copy, its bytes not read yet. */
interface SealSourceCopy {
  item: SealSource['items'][number];
  document: CanonicalDocument;
  /** Checked just now in a job of its own (`ensureCanonicalChecked`). */
  rechecked: boolean;
  /** The size of its file, found before the build was admitted. */
  sizeBytes: number;
}

/** About what the seal's manifest and Events page carry of the audit chain: its events as JSON. */
function auditChainBytes(events: readonly unknown[]): number {
  return Buffer.byteLength(JSON.stringify(events));
}

/** The room a seal build holds in the process-wide budget on PDF bytes in memory. */
interface SealBuildHolding {
  /** Bytes of the source copies, as counted at admission. */
  readonly sources: number;
  resize(bytes: number): void;
  release(): void;
}

/**
 * Admit a seal build to the process-wide budget on PDF bytes held in memory
 * (resident-bytes.ts) before any of its documents is read: the most it will
 * hold at once, its source copies (each file's size) and the largest sealed
 * file it may get back (`sealOutputBound`), counted for the envelope's
 * organisation and as a seal's (`forSeal`): it may use the part of the
 * budget kept for seals, which uploads never take, and while another
 * organisation waits for room one organisation's seals are held to their
 * share. Not admitted within `queueMs`: a busy worker
 * (`PdfWorkerError('busy')`, which completion records as retryable), with
 * nothing read.
 */
async function admitSealBuild(
  orgId: string,
  sources: readonly SealSourceCopy[],
  images: Iterable<string>,
  chainBytes: number,
  queueMs: number,
): Promise<SealBuildHolding> {
  const sourceBytes = sources.reduce((sum, source) => sum + source.sizeBytes, 0);
  const outputBytes = sealOutputBound(sources.map((source) => source.document.sealCost), images, chainBytes);
  let lease: ResidentBytesLease;
  try {
    lease = await reserveResidentBytes(sourceBytes + outputBytes, queueMs, { caller: orgId, forSeal: true });
  } catch (err) {
    if (err instanceof ResidentBytesBusyError) throw new PdfWorkerError('busy');
    throw err;
  }
  return {
    sources: sourceBytes,
    resize: (bytes) => lease.resize(bytes),
    release: () => lease.release(),
  };
}

/**
 * The `'seal'` job input: each document's canonical copy read from storage
 * (the child cannot read files) and plain copies of the rows the render
 * draws from, plus the canonical copies, in item order, for the manifest.
 * The IPC clone drops prototypes, so Prisma `Decimal` coordinates become
 * numbers here; Dates survive it.
 */
async function sealRenderInput(env: SealSource, sources: readonly SealSourceCopy[]): Promise<SealRenderInput> {
  const documents = sources.map((source) => source.document);
  const items: SealRenderInput['items'] = [];
  // Fields nobody signed for, and sender content a signer was not shown,
  // draw nothing (fields/sender-content.ts).
  const undrawn = undrawnFieldIds({ recipients: env.recipients, fields: env.fields, events: env.auditEvents });
  for (const source of sources) {
    const { item, document, rechecked } = source;
    const bytes = await readSealSource(source);
    items.push({
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      fields: env.fields.filter((f) => f.envelopeItemId === item.id).map((f) => renderField(f, undrawn.has(f.id))),
      // A flattened copy (version 7) is held to the flattener's shape instead of the draw-alike rules.
      ...((document.canonicalVersion ?? 0) >= FIRST_FLATTENED_CANONICAL_VERSION ? { flattened: true } : {}),
      // Checked when it was written, or just now in a job of its own: these same bytes either way.
      ...(rechecked || checkedWhenCanonicalized(item.documentFile, document) ? { contentChecked: true } : {}),
    });
  }
  const fieldsById: Record<string, { type: string }> = {};
  for (const f of env.fields) fieldsById[f.id] = { type: f.type };
  const fontKey = env.org?.defaultFieldFont;
  const auditPage: AuditPageData = {
    id: env.id,
    title: env.title,
    createdBy: env.createdBy ? { name: env.createdBy.name ?? null, email: env.createdBy.email ?? null } : null,
    org: env.org ? { name: env.org.name } : null,
    items: env.items.map((it, i) => ({
      title: it.title, documentFile: { sha256: it.documentFile.sha256 }, canonicalSha256: documents[i]!.sha256,
    })),
    recipients: env.recipients.map((r) => ({
      name: r.name, email: r.email, signingStatus: r.signingStatus, signedAt: r.signedAt ?? null,
    })),
    fields: env.fields
      .filter((f) => f.type === 'ATTACHMENT' && f.attachment)
      .map((f) => {
        // The person who supplied the file, as the chain recorded the
        // upload: a recipient row is reused when it changes hands, so its
        // current name is not necessarily theirs.
        const uploader = attachmentUploader(env.auditEvents, f.id, f.attachment!.sha256);
        const name = uploader?.name ?? uploader?.email ?? f.recipient?.name ?? null;
        return {
          type: f.type,
          recipient: name !== null ? { name } : null,
          attachment: { filename: f.attachment!.filename, sha256: f.attachment!.sha256, sizeBytes: f.attachment!.sizeBytes },
        };
      }),
    auditEvents: env.auditEvents.map((e) => ({
      createdAt: e.createdAt, type: e.type, actorEmail: e.actorEmail ?? null, actorName: e.actorName ?? null,
    })),
  };
  // A signing recorded without the field rules' marker was checked under the
  // earlier rule, which its fields are drawn by (fields/visibility.ts).
  const legacy = legacySignerIds(env.recipients, env.auditEvents);
  const oneMark = signedWithOneMark(env.auditEvents);
  const input: SealRenderInput = {
    fieldFont: fontKey === 'serif' || fontKey === 'mono' ? fontKey : 'sans',
    items,
    recipients: env.recipients.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      signatures: r.signatures.map((s) => ({
        imagePngBase64: s.imagePngBase64 ?? null,
        typedSignature: s.typedSignature ?? null,
        fieldId: s.fieldId ?? null,
      })),
      ...(r.recipientRole !== undefined ? { recipientRole: r.recipientRole } : {}),
      ...(r.signingOrder !== undefined ? { signingOrder: r.signingOrder } : {}),
      ...(legacy.has(r.id) ? { legacyVisibility: true } : {}),
      ...(oneMark.has(r.id) ? { legacyMarks: true } : {}),
    })),
    fieldsById,
    ...(env.routingMode !== undefined ? { routingMode: env.routingMode } : {}),
    auditPage,
  };
  return input;
}

/**
 * The recipients whose signing adopted one mark for SIGNATURE and INITIALS
 * fields alike: their `recipient.signed` event records neither
 * `hasDrawnInitials` nor `hasTypedInitials`, which every signing has recorded
 * since the two were captured apart. Only their fields may draw a mark of the
 * other kind (seal-render.ts `signatureFor`); every later signing's marks
 * draw only in fields of their own kind.
 */
function signedWithOneMark(events: SealSource['auditEvents']): Set<string> {
  const oneMark = new Set<string>();
  for (const e of events) {
    if (e.type !== 'recipient.signed' || !e.actorRecipientId) continue;
    const data = e.data && typeof e.data === 'object' ? e.data : {};
    if (!('hasDrawnInitials' in data) && !('hasTypedInitials' in data)) oneMark.add(e.actorRecipientId);
  }
  return oneMark;
}

/**
 * Whether the seal may skip re-checking this copy's content (seal-render.ts
 * `contentChecked`): its row, as this process read it from the database,
 * records COPY_CHECKS_VERSION (the draw-alike checks of version 6, which
 * copies older than version 7 are held to) at the current revision of those
 * checks (`copyChecksCurrent`: COPY_CHECKS_REVISION beside its seal cost),
 * and the copy `readSealSource` read is the one that row names. Its
 * bytes were checked against that same sha256 when read (`readCanonicalPdf`),
 * so the current checks were run on these exact bytes: when the version 6
 * canonicalizer wrote them, or when `ensureCanonicalChecked` read a copy an
 * earlier one wrote (or an earlier revision of the checks passed). A row
 * with no version or no current revision, or one canonicalized during this
 * seal, is checked again.
 */
function checkedWhenCanonicalized(
  row: SealSource['items'][number]['documentFile'],
  document: CanonicalDocument,
): boolean {
  return (
    row.canonicalVersion === COPY_CHECKS_VERSION &&
    copyChecksCurrent({ canonicalVersion: row.canonicalVersion, canonicalSealCost: row.canonicalSealCost ?? null }) &&
    typeof row.canonicalSha256 === 'string' &&
    row.canonicalSha256 === document.sha256
  );
}

function renderField(f: SealSource['fields'][number], undrawn: boolean): SealRenderField {
  return {
    id: f.id,
    type: f.type,
    page: f.page,
    x: Number(f.x.toString()),
    y: Number(f.y.toString()),
    w: Number(f.w.toString()),
    h: Number(f.h.toString()),
    value: f.value,
    recipientId: f.recipientId,
    meta: f.meta ?? null,
    required: f.required,
    // Only where there is one: a legacy signer's condition may read it.
    ...(f.defaultValue ? { defaultValue: f.defaultValue } : {}),
    ...(undrawn ? { undrawn: true } : {}),
  };
}

type SignedManifest = Record<string, unknown> & { recipients: SealedRecipient[] };

/**
 * The parent's side of the seal job's one question. The child is untrusted
 * (it parses untrusted PDFs), so its request is validated and only the first
 * one is answered; any second request, or a malformed one, fails the job as
 * a crashed worker.
 *
 * Residual risk, accepted: the parent signs the digest the child reports and
 * does not re-parse the file it gets back (that would put the parsing back in
 * this process). A child that had code execution could therefore have a
 * manifest signed over a body that differs from what the database says
 * should have been stamped. That needs code execution inside pdf-lib, which
 * is pure JavaScript; the worker exists to contain resource use and to keep
 * keys and database credentials out of the parsing process, and it does.
 * Two checks narrow it: every signature is logged (envelope, manifest hash,
 * key) before it is handed over, and the returned file must contain the
 * signed manifest's attachment stream byte for byte
 * (`containsAttachedManifest`).
 */
function manifestSigner(
  sealedEnv: { id: string; orgId: string },
  orgKey: Awaited<ReturnType<typeof getOrCreateOrgKey>>,
  pqKey: OrgPqKey,
  documents: readonly CanonicalDocument[],
) {
  let requests = 0;
  let violation: string | null = null;
  let parentFailure: { err: unknown } | null = null;
  let signed: {
    manifest: SignedManifest;
    manifestSignature: string;
    recipients: SealedRecipient[];
    /** The exact bytes handed to the child to attach. */
    manifestBytes: Uint8Array;
  } | null = null;
  return {
    async onRequest(body: unknown): Promise<Uint8Array> {
      requests += 1;
      if (requests > 1) {
        violation = 'a second signing request';
        throw new Error('A seal job gets one signed manifest');
      }
      const sealedContent = parseSigningRequest(body);
      if (!sealedContent) {
        violation = 'a malformed signing request';
        throw new Error('Malformed signing request');
      }
      try {
        // Build + sign the manifest exactly as the in-process sealer did.
        const manifest = await buildManifest(sealedEnv, orgKey, pqKey, sealedContent, documents);
        const manifestSha = await manifestContentHash(manifest);
        const manifestSignature = await signHex(sealedEnv.orgId, manifestSha);
        const manifestSignaturePq = signManifestHash(pqKey.secretKey, manifestSha);
        const signedManifest: SignedManifest = { ...manifest, manifestSha256: manifestSha, manifestSignature, manifestSignaturePq };
        const manifestBytes = new TextEncoder().encode(JSON.stringify(signedManifest));
        signed = { manifest: signedManifest, manifestSignature, recipients: manifest.recipients, manifestBytes };
        // Every signature the org key issues is traceable, even one whose
        // sealed file the child then discards.
        log.info(
          { envelopeId: sealedEnv.id, manifestSha256: manifestSha, signedByKeyId: orgKey.keyId, signedByPqKeyId: pqKey.keyId },
          'seal manifest signed for the PDF worker',
        );
        // A copy: the IPC send (or an inline handler) must not share the
        // buffer checked against the output.
        return manifestBytes.slice();
      } catch (err) {
        parentFailure = { err };
        throw err;
      }
    },
    /** The error a failed job rejects with. */
    failure(err: unknown): unknown {
      if (violation) return workerProtocolError(undefined, violation);
      if (err instanceof PdfWorkerError) return err;
      // The child saw only a generic message; the real cause is ours.
      if (parentFailure) return parentFailure.err;
      return err;
    },
    /** The signed manifest, once the one valid request was answered. */
    result() {
      return violation ? null : signed;
    },
  };
}

function workerProtocolError(envelopeId: string | undefined, detail: string): PdfWorkerError {
  log.warn({ envelopeId, detail }, 'PDF worker broke the seal job protocol');
  return new PdfWorkerError('crashed');
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `value`'s own data properties, when it is a plain object with exactly `keys`; otherwise null. */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length) return null;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc)) return null;
    out[key] = desc.value;
  }
  return out;
}

/**
 * The child's `{ sealedContent }`, checked against the SealedContentDigest
 * shape: exactly its fields, the current digest version, a page count the
 * envelope caps allow (plus the audit page) and one lowercase SHA-256 hex
 * digest per page. The parent cannot check that the count matches the
 * rendered output without parsing it (see manifestSigner). Returns a fresh
 * copy, or null.
 */
function parseSigningRequest(body: unknown): SealedContentDigest | null {
  const request = exactRecord(body, ['sealedContent']);
  if (!request) return null;
  const sc = exactRecord(request.sealedContent, ['algorithm', 'digestVersion', 'pageCount', 'pageDigests']);
  if (!sc) return null;
  if (sc.algorithm !== 'sha256' || sc.digestVersion !== CURRENT_SEALED_CONTENT_DIGEST_VERSION) return null;
  const pageCount = sc.pageCount;
  if (typeof pageCount !== 'number' || !Number.isSafeInteger(pageCount)) return null;
  if (pageCount < 1 || pageCount > getEnvelopeSealLimits().maxPages + 1) return null;
  const digests = sc.pageDigests;
  if (!Array.isArray(digests) || digests.length !== pageCount) return null;
  const pageDigests: string[] = [];
  for (let i = 0; i < pageCount; i++) {
    const d: unknown = digests[i];
    if (typeof d !== 'string' || !SHA256_HEX.test(d)) return null;
    pageDigests.push(d);
  }
  return { algorithm: 'sha256', digestVersion: CURRENT_SEALED_CONTENT_DIGEST_VERSION, pageCount, pageDigests };
}

const WARNING_MESSAGES: Record<SealRenderWarningKind, string> = {
  signature_image_embed_failed: 'signature image embed failed; fell back to typed signature',
  drawing_image_embed_failed: 'drawing image embed failed; field left blank',
  stamp_image_embed_failed: 'stamp image embed failed; field left blank',
};

/**
 * Whether `pdf` contains the attachment stream pdf-lib writes for
 * `manifestBytes`: `PDFDocument.attach` stores the file through
 * `PDFContext.flateStream`, i.e. pdf-lib's own pako `deflate` with its
 * default options, and both sealed saves write streams as stored. So the
 * same call here yields the exact bytes the file must hold, and finding them
 * shows the attachment is exactly what was signed, without parsing the file.
 */
export function containsAttachedManifest(pdf: Uint8Array, manifestBytes: Uint8Array): boolean {
  const deflated = PDFContext.create().flateStream(manifestBytes).getContents();
  const haystack = Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength);
  return haystack.indexOf(Buffer.from(deflated.buffer, deflated.byteOffset, deflated.byteLength)) !== -1;
}

/** Headroom over the envelope caps for what the sealed file adds (xref, fonts, audit page, manifest). */
const SEALED_FILE_HEADROOM_BYTES = 64 * 1024 * 1024;
/** Bytes per image pixel the sealed file may hold (an RGBA image stored uncompressed). */
const SEALED_FILE_BYTES_PER_PIXEL = 4;
/** Bytes per copied object the sealed file may spend on its dictionary and xref entry. */
const SEALED_FILE_BYTES_PER_OBJECT = 64;
const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

/**
 * The largest sealed file the parent accepts from the worker: the envelope's
 * stream-byte cap, plus its image pixel budget at 4 bytes a pixel, plus 64
 * bytes for each object the envelope may copy, plus 64 MiB of headroom.
 */
export function maxSealOutputBytes(): number {
  const envelope = getEnvelopeSealLimits();
  return (
    envelope.maxSealBytes +
    getSealImagePixelLimit() * SEALED_FILE_BYTES_PER_PIXEL +
    envelope.maxSealObjects * SEALED_FILE_BYTES_PER_OBJECT +
    SEALED_FILE_HEADROOM_BYTES
  );
}

/** The least headroom a seal build reserves for what the sealed file adds: fonts, the audit page, xref. */
const SEAL_BUILD_BASE_HEADROOM_BYTES = 2 * 1024 * 1024;

/**
 * The largest sealed file a build of these documents and images may get
 * back, by the terms of `maxSealOutputBytes` taken from this envelope rather
 * than from the limits: its documents' recorded stream bytes, the pixels its
 * distinct images declare at 4 bytes a pixel, 64 bytes for each object its
 * documents copy, and headroom for what the seal adds, scaled with the
 * envelope: 2 MiB, a quarter of its stream bytes, and twice its audit chain
 * (`chainBytes`, which the manifest and the Events page carry), never more
 * than the 64 MiB `maxSealOutputBytes` allows (a sealed file adds 5 to 30
 * KiB to small documents, measured). Never more than `maxSealOutputBytes()`,
 * the most the parent accepts. What a seal build reserves for the file it
 * gets back (`admitSealBuild`); a file larger than this is still counted
 * when it arrives (the lease grows), it only delays later reservations.
 */
export function sealOutputBound(costs: readonly PdfSealCost[], images: Iterable<string>, chainBytes = 0): number {
  const most = maxSealOutputBytes();
  const pixels = sealImageDeclaredPixels(images, most / SEALED_FILE_BYTES_PER_PIXEL);
  const streamBytes = costs.reduce((sum, cost) => sum + cost.bytes, 0);
  const headroom = Math.min(
    SEALED_FILE_HEADROOM_BYTES,
    SEAL_BUILD_BASE_HEADROOM_BYTES + Math.ceil(streamBytes / 4) + 2 * chainBytes,
  );
  const bound =
    streamBytes +
    costs.reduce((sum, cost) => sum + cost.objects * SEALED_FILE_BYTES_PER_OBJECT, 0) +
    pixels * SEALED_FILE_BYTES_PER_PIXEL +
    headroom;
  return Math.min(bound, most);
}

/**
 * The child's job output, checked: a non-empty PDF no larger than
 * `maxSealOutputBytes()`, and warnings naming a known kind and a recipient
 * and field type that are in the input. Returns a fresh copy, or null for a
 * malformed output. A file over the size cap is a limit, not a protocol
 * break: it is logged with its size and rejects with
 * `PdfComplexityError('envelope_seal_bytes')`.
 */
export function parseSealJobOutput(output: unknown, input: SealRenderInput, envelopeId?: string): SealJobOutput | null {
  const out = exactRecord(output, ['bytes', 'warnings']);
  if (!out) return null;
  const bytes = out.bytes;
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.byteLength < PDF_HEADER.length) return null;
  if (PDF_HEADER.some((b, i) => bytes[i] !== b)) return null;
  const maxBytes = maxSealOutputBytes();
  if (bytes.byteLength > maxBytes) {
    log.error({ envelopeId, bytes: bytes.byteLength, maxBytes }, 'sealed PDF from the worker is larger than the size cap');
    throw new PdfComplexityError(
      'envelope_seal_bytes',
      `The sealed document is larger than the ${maxBytes}-byte limit for a sealed file`,
    );
  }

  const fields = input.items.flatMap((item) => item.fields);
  const recipientIds = new Set(fields.map((f) => f.recipientId));
  const fieldTypes = new Set(fields.map((f) => f.type));
  const raw = out.warnings;
  if (!Array.isArray(raw) || raw.length > fields.length) return null;
  const warnings: SealRenderWarning[] = [];
  for (const item of raw as unknown[]) {
    const w = exactRecord(item, ['kind', 'recipientId', 'fieldType']);
    if (!w) return null;
    const { kind, recipientId, fieldType } = w;
    if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(WARNING_MESSAGES, kind)) return null;
    if (typeof recipientId !== 'string' || !recipientIds.has(recipientId)) return null;
    if (typeof fieldType !== 'string' || !fieldTypes.has(fieldType)) return null;
    warnings.push({ kind: kind as SealRenderWarningKind, recipientId, fieldType });
  }
  return { bytes, warnings };
}

/**
 * - `sealed`: this call stored the file, the SealedDocument row and the
 *   `envelope.sealed` event.
 * - `already_sealed`: an earlier or concurrent attempt got there first; this
 *   one stored nothing.
 * - `not_completed`: the envelope is not COMPLETED; nothing was stored.
 */
export type SealPersistOutcome = 'sealed' | 'already_sealed' | 'not_completed';

/**
 * Store a sealed build: the file, its DocumentFile + SealedDocument rows and
 * the `envelope.sealed` event, only for a COMPLETED envelope that has no
 * sealed document yet.
 *
 * Idempotent and safe under concurrency: the transaction takes the envelope's
 * row lock and re-checks for a SealedDocument under it, so of any number of
 * attempts exactly one stores rows and an event and the rest return
 * `already_sealed` (the unique envelopeId on SealedDocument backs this up).
 * The PDF is staged under a unique name first and moved into place only by
 * the attempt holding the lock, so a losing attempt never overwrites the file
 * a committed row describes.
 *
 * `collect` defers the `envelope.sealed` webhook (see commitWithEnvelopeEvents).
 */
export async function persistSealedEnvelope(
  build: SealedBuild,
  options: { collect?: AppendedEnvelopeEvent[] } = {},
): Promise<SealPersistOutcome> {
  let staged: StagedSealedPdf;
  try {
    staged = await stageSealedPdf({
      orgId: build.orgId,
      envelopeId: build.envelopeId,
      buffer: build.bytes,
    });
  } finally {
    // Written to disk, or not: either way the build's bytes are not held for it any longer.
    build.release?.();
  }
  try {
    const outcome = await commitWithEnvelopeEvents(build.envelopeId, async (tx, record) => {
      const { count } = await tx.envelope.updateMany({
        where: { id: build.envelopeId, status: 'COMPLETED' },
        data: { updatedAt: new Date() },
      });
      if (count === 0) return 'not_completed' as const;
      const existing = await tx.sealedDocument.findUnique({
        where: { envelopeId: build.envelopeId },
        select: { id: true },
      });
      if (existing) return 'already_sealed' as const;

      const sealedFile = await tx.documentFile.create({
        data: {
          orgId: build.orgId,
          storageType: 'LOCAL_FS',
          storagePath: staged.relativePath,
          mimeType: 'application/pdf',
          sizeBytes: staged.sizeBytes,
          sha256: staged.sha256,
          uploadedById: null,
          scanStatus: 'CLEAN',
          scannedAt: new Date(),
        },
      });
      await tx.sealedDocument.create({
        data: {
          envelopeId: build.envelopeId,
          documentFileId: sealedFile.id,
          manifestJson: build.manifest as Prisma.InputJsonValue,
          manifestSignature: build.manifestSignature,
          chainHeadHash: build.chainHeadHash,
          signedByKeyId: build.signedByKeyId,
          signedByPqKeyId: build.signedByPqKeyId,
        },
      });
      await record({
        envelopeId: build.envelopeId,
        type: 'envelope.sealed',
        data: {
          sha256: staged.sha256,
          sizeBytes: staged.sizeBytes,
          sourceDocumentCount: build.sourceDocumentCount,
        },
      });
      // Last, under the lock: if a write above fails, nothing moved; if the
      // commit fails after this, no row describes the file and the next
      // attempt replaces it.
      await staged.commit();
      return 'sealed' as const;
    }, options);
    if (outcome === 'sealed') {
      log.info(
        { envelopeId: build.envelopeId, sha256: staged.sha256, items: build.sourceDocumentCount, keyId: build.signedByKeyId },
        'envelope sealed and signed',
      );
    }
    return outcome;
  } finally {
    await staged.discard();
  }
}

/** Exported for the round-trip test against Postgres (audit/chain-roundtrip.integration.test.ts): the manifest exactly as a seal lists stored events. */
export async function buildManifest(
  env: any,
  orgKey: { keyId: string; fingerprint: string; publicKeyPem: string; algorithm: string },
  pqKey: { keyId: string; fingerprint: string; publicKeyPem: string },
  sealedContent: SealedContentDigest,
  documents: readonly CanonicalDocument[],
) {
  const head = env.auditEvents[env.auditEvents.length - 1];
  const sourceHashes = env.items.map((it: any, i: number) => ({
    itemOrder: it.order,
    title: it.title,
    sourceSha256: it.documentFile.sha256,
    // The canonical copy: what the signers were shown and the seal was built from.
    canonicalSha256: documents[i]!.sha256,
    // The canonical page count: the pages the signers saw and the seal copied.
    pageCount: documents[i]!.pageCount,
  }));
  const recipientSummaries: SealedRecipient[] = env.recipients.map((r: any) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    role: r.recipientRole,
    signingOrder: r.signingOrder,
    signingStatus: r.signingStatus,
    signedAt: r.signedAt?.toISOString() ?? null,
  }));
  const events = env.auditEvents.map((e: any) => ({
    seq: e.seq,
    type: e.type,
    // The one formatter of an event's instant: the string its body was hashed with (audit/canonical.ts).
    createdAt: auditEventTime(e.createdAt),
    actor: { userId: e.actorUserId, recipientId: e.actorRecipientId, email: e.actorEmail, name: e.actorName },
    ipAddress: e.ipAddress,
    userAgent: e.userAgent,
    data: e.data,
    prevHash: e.prevHash,
    eventHash: e.eventHash,
    signature: e.signature,
    signedByKeyId: e.signedByKeyId,
  }));
  return {
    // 4: signed with ML-DSA-65 as well as Ed25519 (`signedBy.pq`, `manifestSignaturePq`).
    // 3: sealedContent carries digestVersion (see content-digest.ts).
    version: 4,
    generator: 'DocuRidge',
    envelope: {
      id: env.id,
      orgId: env.orgId,
      title: env.title,
      sentAt: env.sentAt?.toISOString() ?? null,
      completedAt: env.completedAt?.toISOString() ?? null,
    },
    signedBy: {
      keyId: orgKey.keyId,
      fingerprint: orgKey.fingerprint,
      algorithm: orgKey.algorithm,
      publicKeyPem: orgKey.publicKeyPem,
      // Inside the hashed content, so each signature covers both keys.
      pq: {
        keyId: pqKey.keyId,
        fingerprint: pqKey.fingerprint,
        algorithm: ML_DSA_65,
        publicKeyPem: pqKey.publicKeyPem,
      },
    },
    documents: sourceHashes,
    sealedContent,
    recipients: recipientSummaries,
    auditChain: {
      head: head?.eventHash ?? null,
      length: env.auditEvents.length,
      events,
    },
  };
}
