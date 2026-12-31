/**
 * Offline verification of a DocuRidge sealed PDF: the logic behind
 * `npm run verify` (scripts/verify.ts is the CLI wrapper).
 *
 * Checks the file is a single revision whose cross-reference table resolves
 * every object to its one definition (pdf-structure.ts), so pdf-lib's view
 * is the viewer's. Then reads the embedded `docuridge-manifest.json`, checks the manifest hash and
 * signature, walks the audit chain (event hashes, signatures, head), and
 * recomputes the per-page sealed-content digest with the version the
 * manifest declares. It never consults the database.
 *
 * A version 4 manifest is signed twice, with Ed25519 and with ML-DSA-65, and
 * both signatures must verify. The audit events carry Ed25519 signatures only;
 * the ML-DSA one covers them through the manifest hash.
 *
 * Every check above is relative to the public keys in `signedBy`, which
 * come from the PDF under test: a forger can re-sign an altered document
 * with a fresh key and pass all of them. Authenticity therefore needs a
 * trust anchor obtained independently of the PDF (`options.trust`: the org's
 * public key or its SHA-256 fingerprint). Without one, `keyTrusted` is false
 * and callers must not report the document as verified.
 */

import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFString } from 'pdf-lib';
import {
  GENESIS_PREV_HASH,
  auditEventHashVersion,
  hashAuditEventBody,
  manifestContentHash,
  publicKeyFromPem,
  verifyHexSignature,
} from '../audit/canonical';
import { ML_DSA_65, mlDsaFingerprint, mlDsaPublicKeyFromPem, verifyManifestHash } from '../crypto/ml-dsa';
import { ACTIONABLE_ROLES, chainBindings, rosterDigest, signerIdentityDigest, titleDigest, type SigningBinding } from '../audit/binding';
import {
  CURRENT_SEALED_CONTENT_DIGEST_VERSION,
  SUPPORTED_SEALED_CONTENT_DIGEST_VERSIONS,
  SealedContentStructureError,
  sealedContentDigestFromBytes,
  sealedContentDigestVersion,
  type SealedContentDigest,
  type SealedContentDigestVersion,
} from '../pdf/content-digest';
import { PdfDecodeLimitError, loadPdfWithDecodeLimits } from '../pdf/decode-limits';
import { MAX_PAGES as SEALED_MAX_PAGES, assertBarePageTreeNodes, sealedMaxParseObjects } from '../pdf/page-tree';

// The sealed-PDF parse-object ceiling (envelope seal-object cap plus this
// headroom), separate from PDF_MAX_PARSE_OBJECTS for source uploads.
export { SEALED_PARSE_OBJECT_HEADROOM, sealedMaxParseObjects } from '../pdf/page-tree';
import { PdfComplexityError } from '../pdf/seal-limits';
import {
  MANIFEST_ATTACHMENT_NAME,
  catalogAssociatedFiles,
  decodePdfText,
  isSameObject,
  listEmbeddedFiles,
  manifestEntryIndex,
  type EmbeddedFileEntry,
  type EmbeddedFiles,
} from '../pdf/embedded-files';
import { PdfStructureError, checkPdfStructure } from './pdf-structure';
import { printable } from './printable';

/**
 * A genuine manifest is tens of KB; refuse to inflate an attachment past
 * this. It has to admit the largest one a seal makes by default: an audit
 * chain of 32 MiB (AUDIT_CHAIN_SEAL_MAX_BYTES, audit/chain-budget.ts) and the
 * summaries beside it.
 */
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

/** 1: no sealedContent. 2, 3: with it. 4: signed with ML-DSA-65 as well. */
const SUPPORTED_MANIFEST_VERSIONS = [1, 2, 3, 4];
const FIRST_PQ_MANIFEST_VERSION = 4;

export interface ManifestEvent {
  seq: number;
  type: string;
  createdAt: string;
  actor: { userId: string | null; recipientId: string | null; email: string | null; name?: string | null };
  ipAddress: string | null;
  userAgent: string | null;
  data: unknown;
  prevHash: string;
  eventHash: string;
  signature: string;
  signedByKeyId: string;
}

export interface Manifest {
  version: number;
  generator: string;
  envelope: { id: string; orgId: string; title: string; sentAt: string | null; completedAt: string | null };
  signedBy: {
    keyId: string;
    fingerprint: string;
    algorithm: string;
    publicKeyPem: string;
    /** The ML-DSA-65 key (version 4 on). */
    pq?: { keyId: string; fingerprint: string; algorithm: string; publicKeyPem: string };
  };
  /** `canonicalSha256`: the canonical copy the signers were shown and the seal was built from (seals since 2026-10-24). */
  documents: { itemOrder: number; title: string; sourceSha256: string; canonicalSha256?: string; pageCount: number }[];
  sealedContent?: { algorithm: string; digestVersion?: number; pageCount: number; pageDigests: string[] };
  recipients: { id: string; name: string; email: string; role: string; signingOrder: number; signingStatus: string; signedAt: string | null }[];
  auditChain: { head: string | null; length: number; events: ManifestEvent[] };
  manifestSha256: string;
  manifestSignature: string;
  /** ML-DSA-65 over `manifestSha256` (version 4 on). */
  manifestSignaturePq?: string;
}

/** Keys the relying party trusts, obtained out of band (never from the PDF). */
export interface TrustAnchors {
  /** Ed25519 keys. */
  publicKeys: Uint8Array[];
  /** Lower-case hex SHA-256 of the raw 32-byte Ed25519 public key. */
  fingerprints: string[];
  /**
   * ML-DSA-65 keys and fingerprints. Kept apart from the Ed25519 ones because
   * a fingerprint does not say which algorithm it is of: with one list, a
   * forger who can make Ed25519 signatures would strip the ML-DSA fields and
   * pass on the Ed25519 match alone. When any is given, a document without a
   * matching ML-DSA signature fails.
   */
  pqPublicKeys?: Uint8Array[];
  pqFingerprints?: string[];
  /** Where the anchors came from, for the report (e.g. "--key org.pem"). */
  source: string;
}

export interface VerifyOptions {
  /** Refuse manifests and digests that do not cover the whole document body. */
  strict?: boolean;
  trust?: TrustAnchors;
  /** Parse-object ceiling for the file; default `sealedMaxParseObjects()`. */
  maxParseObjects?: number;
}

export const UNTRUSTED_KEY_SOURCE = 'embedded in the document (untrusted)';

/** Fingerprint as the app computes it: sha256 of the raw public key, hex. */
export function fingerprintOf(publicKey: Uint8Array): string {
  return createHash('sha256').update(publicKey).digest('hex');
}

export function normalizeFingerprint(input: string): string {
  const fp = input.replace(/[\s:]/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(fp)) {
    throw new Error(`Invalid key fingerprint "${input}": expected 64 hex characters (SHA-256).`);
  }
  return fp;
}

const PQ_PREFIX = /^\s*ml-dsa-65\s*:/i;

/** Whether a fingerprint says it is of an ML-DSA-65 key, as the app prints those. */
export function isPqFingerprint(input: string): boolean {
  return PQ_PREFIX.test(input);
}

export function normalizePqFingerprint(input: string): string {
  return normalizeFingerprint(input.replace(PQ_PREFIX, ''));
}

/**
 * Every DocuRidge public key PEM block in a key file (a file may list rotated
 * keys), by the algorithm its label names. Lines starting with `#` are
 * comments; anything else outside a block is refused, because it may be a
 * damaged block, and a key silently left out is a check silently not made.
 */
export function parsePublicKeyFile(contents: string): { ed25519: Uint8Array[]; mlDsa65: Uint8Array[] } {
  const blocks = contents.match(/-----BEGIN [A-Z0-9 -]*PUBLIC KEY-----[\s\S]*?-----END [A-Z0-9 -]*PUBLIC KEY-----/g) ?? [];
  if (blocks.length === 0) throw new Error('Key file contains no PEM public key block.');
  const rest = blocks.reduce((text, block) => text.replace(block, ''), contents);
  if (rest.split(/\r?\n/).some((line) => line.trim() && !line.trim().startsWith('#'))) {
    throw new Error('Key file contains text outside its PEM public key blocks; one may be damaged. Start comments with #.');
  }
  const isMlDsa = (block: string) => block.startsWith('-----BEGIN DOCURIDGE ML-DSA-65 ');
  return {
    ed25519: blocks.filter((b) => !isMlDsa(b)).map((block) => publicKeyFromPem(block)),
    mlDsa65: blocks.filter(isMlDsa).map((block) => mlDsaPublicKeyFromPem(block)),
  };
}

export interface VerifyResult {
  ok: boolean;
  /** Failure code (stable, documented in README/SECURITY.md). */
  code?: string;
  /** `reasonLines` joined by line feeds: the only line breaks in it are ones this module's code wrote. */
  reason?: string;
  /**
   * The reason, line by line, each line `printable` (no line break and no
   * control character). A reason has more than one line only where the
   * check that failed gave its lines as a list; no text from the PDF, and
   * no message forwarded from another module, can start a line.
   */
  reasonLines?: string[];
  /**
   * The manifest as the PDF holds it, set before any check: unverified
   * unless `ok`, and any field may be missing or of another type. Print its
   * strings through `printable`.
   */
  manifest?: Manifest;
  /** Progress lines for each check that passed, in order. */
  checks: string[];
  /** Sealed-content digest version checked; undefined for a v1 manifest without one. */
  digestVersion?: number;
  /** v1 manifest: no page-content digest at all. */
  legacyManifest: boolean;
  /**
   * Digest older than the current version (see `digestVersion`). Version 1
   * covers page content streams only; version 2 covers each page's whole
   * graph but signs neither the page tree nor the attachment set (this
   * verifier still checks both structurally for every version); version 3
   * signs those too, but like 2 does not record whether a value is written
   * directly or through a reference, so a file with a value re-spelled the
   * other way, which some viewers read differently, matches it as well.
   */
  legacyDigest: boolean;
  /**
   * How many of the chain's events sign their own time (body version 2);
   * the rest were recorded before 2026-11-21 and their times are covered by
   * the manifest signature only. Set once the chain has been walked.
   */
  eventTimesSigned?: number;
  /** True only when the document's keys matched every kind of trust anchor the caller supplied, and at least one was. Set before the signatures are checked: it means nothing unless `ok`. */
  keyTrusted: boolean;
  /** The manifest carries an ML-DSA-65 signature as well (version 4 on). */
  pqSigned: boolean;
  /**
   * True only when the ML-DSA key matched an ML-DSA anchor supplied by the
   * caller. When false, nothing but the Ed25519 signature vouches for it.
   */
  pqKeyTrusted: boolean;
  /** Where the key the signatures were checked against came from. */
  keySource: string;
  /** Fingerprint computed from the key embedded in the manifest. */
  embeddedFingerprint?: string;
  /** Fingerprint computed from the ML-DSA key embedded in the manifest. */
  embeddedPqFingerprint?: string;
}

class VerifyFailure extends Error {
  constructor(readonly lines: string[], readonly code: string) {
    super(lines.join('\n'));
  }
}

/**
 * Fail a check. `reason` is one line, or a list of lines for a reason that
 * shows values under one another. A string is always ONE line, whatever it
 * holds: `reasonLines` escapes its line feeds with every other control
 * character. So a message that quotes the PDF without escaping it (here, or
 * forwarded from the structure check, the page-tree walk or pdf-lib) can
 * garble its own line and nothing else; it cannot put a line of the PDF's
 * wording, a fake verdict say, under the real one. The lines of a list are
 * the verifier's own: the PDF never decides how many there are.
 */
function fail(reason: string | string[], code: string): never {
  throw new VerifyFailure(typeof reason === 'string' ? [reason] : reason, code);
}

/** Each line made `printable`: applied to every reason, in one place, whoever wrote it. */
function reasonLines(lines: string[]): string[] {
  return lines.map((line) => printable(line));
}

export async function verifySealedPdf(bytes: Uint8Array, options: VerifyOptions = {}): Promise<VerifyResult> {
  const result: VerifyResult = {
    ok: false,
    checks: [],
    legacyManifest: false,
    legacyDigest: false,
    keyTrusted: false,
    pqSigned: false,
    pqKeyTrusted: false,
    keySource: UNTRUSTED_KEY_SOURCE,
  };
  try {
    await runChecks(bytes, options, result);
    result.ok = true;
  } catch (err) {
    let lines: string[];
    if (err instanceof VerifyFailure) {
      result.code = err.code;
      lines = err.lines;
    } else if (err instanceof PdfDecodeLimitError) {
      result.code = 'decode_limit';
      lines = [`PDF exceeds the decode limits: ${err.message}`];
    } else if (err instanceof PdfComplexityError && err.limit === 'parse_objects') {
      result.code = 'sealed_content_too_complex';
      lines = [`The file holds more objects than a sealed PDF may (${err.message}).`];
    } else {
      throw err;
    }
    result.reasonLines = reasonLines(lines);
    result.reason = result.reasonLines.join('\n');
  }
  return result;
}

async function runChecks(bytes: Uint8Array, options: VerifyOptions, result: VerifyResult): Promise<void> {
  // 0. File structure, before anything is read through pdf-lib: one revision,
  //    one definition per object, resolved by the xref the way viewers do.
  const maxParseObjects = options.maxParseObjects ?? sealedMaxParseObjects();
  try {
    await checkPdfStructure(bytes, { maxParseObjects, unreferencedPayloads: true });
  } catch (err) {
    if (err instanceof PdfStructureError) fail(err.message, err.code);
    throw err;
  }
  result.checks.push('single revision; every object defined once, where the cross-reference table says');

  let doc: PDFDocument;
  try {
    doc = await loadPdfWithDecodeLimits(bytes, {
      ignoreEncryption: true,
      maxPages: SEALED_MAX_PAGES,
      maxParseObjects,
      pageTreeMode: 'sealed',
    });
  } catch (err) {
    if (err instanceof PdfDecodeLimitError) throw err;
    if (err instanceof PdfComplexityError && err.limit === 'parse_objects') throw err;
    if (err instanceof SealedContentStructureError) fail(err.message, err.code);
    if (err instanceof PdfComplexityError && err.limit === 'pages') fail(err.message, 'sealed_content_page_tree');
    fail('No DocuRidge manifest embedded in this PDF.', 'no_manifest');
  }
  const attachments = listEmbeddedFiles(doc);
  const manifestIndex = manifestEntryIndex(attachments.entries);
  if (manifestIndex === -2) {
    fail(
      `More than one attachment is named ${MANIFEST_ATTACHMENT_NAME}; a sealed PDF has exactly one, so a second was added after sealing.`,
      'manifest_ambiguous',
    );
  }
  let manifest: Manifest;
  try {
    manifest = readManifestAttachment(attachments.entries[manifestIndex]);
  } catch (err) {
    if (err instanceof PdfDecodeLimitError) throw err;
    if (err instanceof ManifestEncodingError) fail(err.message, err.code);
    fail('No DocuRidge manifest embedded in this PDF.', 'no_manifest');
  }
  result.manifest = manifest;
  result.checks.push('manifest attachment is stored as the sealer writes it, and its text is the text that was signed');

  // The version decides which signatures are required, so it is read before
  // any is checked: an unknown one is not guessed at, and ML-DSA fields on a
  // version that has none are not passed over.
  const manifestVersion: unknown = manifest.version;
  if (!SUPPORTED_MANIFEST_VERSIONS.includes(manifestVersion as number)) {
    fail(`Unsupported manifest version ${printable(manifestVersion)}; upgrade the verifier.`, 'manifest_version');
  }
  const pqKeyEntry: unknown = manifest.signedBy?.pq;
  if ((manifestVersion as number) < FIRST_PQ_MANIFEST_VERSION) {
    if (pqKeyEntry !== undefined || manifest.manifestSignaturePq !== undefined) {
      fail(`The manifest carries ML-DSA fields, which a version ${printable(manifestVersion)} manifest does not have.`, 'manifest_version');
    }
  } else if (typeof pqKeyEntry !== 'object' || pqKeyEntry === null || manifest.manifestSignaturePq === undefined) {
    fail(`A version ${printable(manifestVersion)} manifest is signed with ML-DSA-65 too, and this one lacks that key or signature.`, 'pq_signature_missing');
  }

  let publicKey: Uint8Array;
  try {
    // `?.`: a manifest without signedBy is refused here, as any bad key is.
    publicKey = publicKeyFromPem(manifest.signedBy?.publicKeyPem);
  } catch {
    fail('Manifest carries no valid Ed25519 public key.', 'bad_public_key');
  }
  const embeddedFingerprint = fingerprintOf(publicKey);
  result.embeddedFingerprint = embeddedFingerprint;
  if (String(manifest.signedBy.fingerprint).toLowerCase() !== embeddedFingerprint) {
    fail(
      [`Manifest signedBy.fingerprint does not match its embedded public key.`, `  declared ${printable(manifest.signedBy.fingerprint)}`, `  computed ${embeddedFingerprint}`],
      'fingerprint_mismatch',
    );
  }

  let pqPublicKey: Uint8Array | null = null;
  if (manifest.signedBy.pq) {
    const pq = manifest.signedBy.pq;
    if (pq.algorithm !== ML_DSA_65) fail(`Unsupported second signature algorithm ${printable(pq.algorithm)}; upgrade the verifier.`, 'manifest_version');
    try {
      pqPublicKey = mlDsaPublicKeyFromPem(pq.publicKeyPem);
    } catch {
      fail('Manifest carries no valid ML-DSA-65 public key.', 'bad_public_key');
    }
    const pqFingerprint = mlDsaFingerprint(pqPublicKey);
    result.embeddedPqFingerprint = pqFingerprint;
    if (pq.fingerprint !== pqFingerprint) {
      fail(
        [`Manifest signedBy.pq.fingerprint does not match its embedded public key.`, `  declared ${printable(pq.fingerprint)}`, `  computed ${pqFingerprint}`],
        'fingerprint_mismatch',
      );
    }
  }

  // 0. Trust anchors: the embedded keys must be ones the caller already
  //    trusts, one of each kind of anchor supplied.
  if (options.trust) {
    const { pqPublicKeys = [], pqFingerprints = [] } = options.trust;
    const pqPinned = pqPublicKeys.length > 0 || pqFingerprints.length > 0;
    const edPinned = options.trust.publicKeys.length > 0 || options.trust.fingerprints.length > 0;
    if (result.embeddedPqFingerprint && options.trust.fingerprints.includes(result.embeddedPqFingerprint)) {
      fail(
        `The trusted fingerprint ${result.embeddedPqFingerprint} is this document's ML-DSA key, given as an Ed25519 one, where it would check nothing; give it with --pq-fingerprint.`,
        'anchor_algorithm',
      );
    }
    const trusted =
      (pqPinned && !edPinned) ||
      options.trust.fingerprints.includes(embeddedFingerprint) ||
      options.trust.publicKeys.some((k) => Buffer.from(k).equals(Buffer.from(publicKey)));
    if (!trusted) {
      fail(
        `This document was signed by key ${embeddedFingerprint}, which is not the trusted key (${options.trust.source}).`,
        'untrusted_key',
      );
    }
    if (pqPinned) {
      if (!pqPublicKey) {
        fail(
          [
            `This document has no ML-DSA signature, and a trusted ML-DSA key was supplied (${options.trust.source}).`,
            '  It was either sealed before the organisation signed with ML-DSA, or had that signature removed. Nothing in the file can tell which.',
          ],
          'pq_signature_missing',
        );
      }
      const pqTrusted =
        pqFingerprints.includes(result.embeddedPqFingerprint!) ||
        pqPublicKeys.some((k) => Buffer.from(k).equals(Buffer.from(pqPublicKey!)));
      if (!pqTrusted) {
        fail(
          `This document's ML-DSA key is ${result.embeddedPqFingerprint}, which is not the trusted one (${options.trust.source}).`,
          'untrusted_pq_key',
        );
      }
      result.pqKeyTrusted = true;
      result.checks.push(`ML-DSA key ${result.embeddedPqFingerprint} matches the trusted key (${options.trust.source})`);
    }
    result.keyTrusted = true;
    result.keySource = options.trust.source;
    if (edPinned) result.checks.push(`signing key ${embeddedFingerprint} matches the trusted key (${options.trust.source})`);
  }

  // 1. Manifest content hash + signature.
  const reportedSha = manifest.manifestSha256;
  const recomputedSha = await manifestContentHash(manifest);
  if (recomputedSha !== reportedSha) {
    fail([`Manifest content hash mismatch.`, `  reported: ${printable(reportedSha)}`, `  recomputed: ${recomputedSha}`], 'manifest_hash');
  }
  result.checks.push('manifest content hash matches');

  const manifestSigOk = await verifyHexSignature({ publicKey, hexHash: reportedSha, hexSignature: manifest.manifestSignature });
  if (!manifestSigOk) fail('Manifest signature is invalid.', 'manifest_signature');
  result.checks.push('manifest signature verified');
  if (pqPublicKey) {
    if (!verifyManifestHash({ publicKey: pqPublicKey, manifestSha256: reportedSha, signature: manifest.manifestSignaturePq })) {
      fail('Manifest ML-DSA signature is invalid.', 'pq_manifest_signature');
    }
    result.pqSigned = true;
    result.checks.push('manifest ML-DSA-65 signature verified');
  }

  // 2. Audit chain integrity + signatures.
  let prev = GENESIS_PREV_HASH;
  let timeSigned = 0;
  for (const e of manifest.auditChain.events) {
    if (e.prevHash !== prev) {
      fail([`Chain broken at seq ${printable(e.seq)}: prevHash mismatch.`, `  expected ${prev}`, `  got      ${printable(e.prevHash)}`], 'chain_prev_hash');
    }
    const body = {
      envelopeId: manifest.envelope.id,
      seq: e.seq,
      type: e.type,
      actorUserId: e.actor.userId ?? null,
      actorRecipientId: e.actor.recipientId ?? null,
      actorEmail: e.actor.email ?? null,
      actorName: e.actor.name ?? null,
      ipAddress: e.ipAddress ?? null,
      userAgent: e.userAgent ?? null,
      data: e.data ?? null,
      prevHash: e.prevHash,
    };
    const event = `Event ${printable(e.seq)} (${printable(e.type)})`;
    // An event keeps the body version it was signed in. Version 2 signs the
    // event's time, so a manifest that lists another time for it matches
    // neither rule; version 1 (events recorded before times were signed)
    // leaves the time to the manifest signature alone.
    const version = await auditEventHashVersion(body, e.createdAt, e.eventHash);
    if (!version) {
      // Every line starts with the verifier's own words; the hashes it
      // computed are hex, and what the manifest holds comes last on its line.
      const timed = typeof e.createdAt === 'string' ? await hashAuditEventBody({ ...body, createdAt: e.createdAt }) : null;
      fail(
        [
          `${event} eventHash mismatch.`,
          `  expected ${timed ?? '(no time listed)'} (with the listed time, as events are signed now)`,
          `  or       ${await hashAuditEventBody(body)} (without it, as events recorded before times were signed)`,
          `  got      ${printable(e.eventHash)}`,
        ],
        'event_hash',
      );
    }
    if (version === 2) timeSigned += 1;
    if (!e.signature) fail(`${event} is unsigned.`, 'event_unsigned');
    const sigOk = await verifyHexSignature({ publicKey, hexHash: e.eventHash, hexSignature: e.signature });
    if (!sigOk) fail(`${event} signature is invalid.`, 'event_signature');
    prev = e.eventHash;
  }
  result.checks.push(`${printable(manifest.auditChain.length)} audit event hash(es) verified`);
  result.checks.push(`${printable(manifest.auditChain.length)} audit event signature(s) verified`);
  result.eventTimesSigned = timeSigned;
  result.checks.push(`${timeSigned} audit event time(s) covered by the event's own signature`);

  // 3. Chain head consistency.
  if (manifest.auditChain.head && manifest.auditChain.head !== prev) {
    fail(`Chain head mismatch: declared ${printable(manifest.auditChain.head)}, computed ${prev}`, 'chain_head');
  }
  result.checks.push('chain head matches declared head');

  // 3b. The manifest's own summaries against the signed events.
  checkManifestAgainstChain(manifest, result);

  // 4. Attachments: the seal attaches the manifest and nothing else, for
  //    every version (v3 also signs the rest of the set, which must be empty).
  checkAttachments(doc, attachments, manifestIndex);
  result.checks.push(`${MANIFEST_ATTACHMENT_NAME} is the only embedded file`);

  // 5. Sealed page-content digest, recomputed with the version it was sealed with.
  const declared = manifest.sealedContent;
  if (!declared) {
    if (options.strict) {
      fail('Manifest predates page-content binding (version 1); --strict requires a v2+ manifest.', 'sealed_content_missing');
    }
    result.legacyManifest = true;
    return;
  }
  const version = sealedContentDigestVersion(declared);
  if (!SUPPORTED_SEALED_CONTENT_DIGEST_VERSIONS.includes(version)) {
    fail(`Unsupported sealed-content digest version ${printable(declared.digestVersion)}; upgrade the verifier.`, 'sealed_content_version');
  }
  result.digestVersion = version;
  if (version < 3) {
    // Versions 1 and 2 do not sign /Pages nodes; refuse any key on them the
    // sealer never wrote, since viewers inherit it onto pages.
    try {
      assertBarePageTreeNodes(doc);
    } catch (err) {
      if (err instanceof SealedContentStructureError) fail(err.message, err.code);
      throw err;
    }
  }
  let recomputed: SealedContentDigest;
  try {
    recomputed = await sealedContentDigestFromBytes(bytes, version as SealedContentDigestVersion);
  } catch (err) {
    if (err instanceof SealedContentStructureError) fail(err.message, err.code);
    throw err;
  }
  if (recomputed.pageCount !== declared.pageCount) {
    fail([`Sealed content page count mismatch.`, `  expected ${printable(declared.pageCount)}`, `  got      ${recomputed.pageCount}`], 'sealed_content_pages');
  }
  for (let i = 0; i < declared.pageDigests.length; i++) {
    const expected = declared.pageDigests[i]!;
    const got = recomputed.pageDigests[i]!;
    if (expected !== got) {
      fail([`Page ${i + 1} content digest mismatch.`, `  expected ${printable(expected)}`, `  got      ${got}`], 'sealed_content_digest');
    }
  }
  result.checks.push(`${printable(declared.pageDigests.length)} page content digest(s) verified (digest version ${version})`);
  if (version < CURRENT_SEALED_CONTENT_DIGEST_VERSION) {
    if (options.strict) {
      fail(
        version === 1
          ? `Sealed-content digest version 1 covers page content streams only, not nested resources, annotations, page boxes or the page tree; --strict requires version ${CURRENT_SEALED_CONTENT_DIGEST_VERSION}.`
          : version === 2
            ? `Sealed-content digest version 2 does not sign the page tree or the attachment set, nor record whether a value is written directly or through a reference; --strict requires version ${CURRENT_SEALED_CONTENT_DIGEST_VERSION}.`
            : `Sealed-content digest version ${version} does not record whether a value is written directly or through a reference, which some viewers read differently; --strict requires version ${CURRENT_SEALED_CONTENT_DIGEST_VERSION}.`,
        'sealed_content_legacy_digest',
      );
    }
    result.legacyDigest = true;
  }
}

// ─── Manifest summaries against the chain ────────────────────────────────

/**
 * `recipients` and `documents` are summaries the seal copies from rows; the
 * events are what was signed when things happened. Where an event commits to
 * what a summary says (audit/binding.ts), the two must agree:
 *
 *  - the chain signs or skips each recipient once and sends once: a second
 *    commitment for one recipient (`recipient_binding`) or a second
 *    `envelope.sent` (`envelope_binding`) fails, where one of them commits
 *    to something or the envelope was sent with `binding`;
 *  - a recipient whose `recipient.signed` carries a binding must be listed,
 *    as SIGNED, with the name and email the binding's digest was taken over
 *    and the `signedAt` it records; likewise a skipped one, as SKIPPED;
 *  - when `envelope.sent` says every signing of the envelope is bound, a
 *    recipient listed as SIGNED or SKIPPED must have such an event, one
 *    listed with a signing role must be one or the other, the list as a
 *    whole (ids, roles, names, emails) must give the roster digest of the
 *    latest `layout` in the chain, the title must be the one sent, and the
 *    documents must be, in order, the canonical copies that event lists.
 *
 * A chain recorded before bindings existed has none of these, so nothing is
 * compared and a file sealed then verifies as it always did.
 */
function checkManifestAgainstChain(manifest: Manifest, result: VerifyResult): void {
  const chain = chainBindings(
    manifest.auditChain.events.map((e) => ({ type: e.type, actorRecipientId: e.actor?.recipientId ?? null, data: e.data })),
  );
  const unsupported = (what: string): never =>
    fail(`${what} carries a binding this verifier cannot read; upgrade the verifier.`, 'binding_version');
  if (chain.sent?.unreadable) return unsupported('envelope.sent');
  // One commitment per recipient's signing or skip, and one send: with two,
  // the summaries could be held to whichever suits, so neither is.
  for (const repeated of chain.repeated) {
    if (repeated.event === 'envelope.sent') {
      fail('The audit chain records envelope.sent more than once; an envelope is sent once.', 'envelope_binding');
    } else {
      fail(
        `The audit chain records recipient ${printable(repeated.recipientId)} as signed or skipped more than once; a recipient signs or is skipped once.`,
        'recipient_binding',
      );
    }
  }
  const listed = new Map<string, Manifest['recipients'][number]>();
  for (const r of Array.isArray(manifest.recipients) ? manifest.recipients : []) {
    if (r && typeof r.id === 'string') listed.set(r.id, r);
  }

  let compared = 0;
  const compare = (id: string, bound: SigningBinding | 'unreadable' | null, status: 'SIGNED' | 'SKIPPED') => {
    const event = status === 'SIGNED' ? 'recipient.signed' : 'recipient.skipped_by_condition';
    if (bound === null) return;
    if (bound === 'unreadable') return unsupported(`The ${event} event of recipient ${printable(id)}`);
    const r = listed.get(id);
    const mismatch = (what: string): never =>
      fail(`Recipient ${printable(id)} in the manifest does not match the signed ${event} event: ${what}.`, 'recipient_binding');
    if (!r) return mismatch('the manifest does not list them');
    if (r.signingStatus !== status) return mismatch(`listed as ${printable(r.signingStatus)}`);
    if (typeof r.name !== 'string' || typeof r.email !== 'string' || signerIdentityDigest(r.name, r.email) !== bound.signer) {
      return mismatch('the name or email is not the one recorded at the time');
    }
    if (status === 'SIGNED' && r.signedAt !== bound.signedAt) return mismatch('the signing time is not the one recorded');
    compared += 1;
  };
  // A recipient signs or is skipped once (a second commitment failed above);
  // in a chain from before bindings, where both may stand, the signing is their outcome.
  for (const [id, bound] of chain.signed) compare(id, bound, 'SIGNED');
  for (const [id, bound] of chain.skipped) if (!chain.signed.has(id)) compare(id, bound, 'SKIPPED');
  if (compared > 0) result.checks.push(`${compared} recipient(s) match the signed events that recorded them`);

  const sent = chain.sent;
  if (!sent?.everySigningBound) return;
  for (const [id, r] of listed) {
    const events = r.signingStatus === 'SIGNED' ? chain.signed : r.signingStatus === 'SKIPPED' ? chain.skipped : null;
    if (events && !events.get(id)) {
      fail(
        `Recipient ${printable(id)} is listed as ${printable(r.signingStatus)}, and no signed event in the audit chain records that.`,
        'recipient_binding',
      );
    }
  }
  // Who the recipients are, as the chain last recorded it: a row added,
  // removed, renamed or given another role after that is not in the digest.
  const layout = chain.layout;
  if (layout === null || layout === 'unreadable') return unsupported('envelope.sent, or a later change of recipients,');
  const roster: Array<{ id: string; role: string; name: string; email: string }> = [];
  for (const r of Array.isArray(manifest.recipients) ? manifest.recipients : []) {
    if (!r || typeof r.id !== 'string' || typeof r.role !== 'string' || typeof r.name !== 'string' || typeof r.email !== 'string') {
      fail('A recipient in the manifest is not listed in full, so the list cannot be compared with the one the audit chain recorded.', 'recipient_binding');
    }
    if (ACTIONABLE_ROLES.includes(r.role) && r.signingStatus !== 'SIGNED' && r.signingStatus !== 'SKIPPED') {
      fail(`Recipient ${printable(r.id)} has a signing role and is listed as neither signed nor skipped.`, 'recipient_binding');
    }
    roster.push({ id: r.id, role: r.role, name: r.name, email: r.email });
  }
  if (rosterDigest(roster) !== layout.roster) {
    fail('The recipients the manifest lists (who they are, and in which role) are not the ones the audit chain last recorded.', 'recipient_binding');
  }
  result.checks.push(`${roster.length} recipient(s) are the ones the audit chain recorded, in the roles it recorded`);
  if (typeof manifest.envelope?.title !== 'string' || titleDigest(manifest.envelope.title) !== sent.title) {
    fail('The envelope title in the manifest is not the title that was sent for signature.', 'envelope_binding');
  }

  const documents = Array.isArray(manifest.documents) ? manifest.documents : [];
  // An envelope of so many documents that the event's list was cut to its size: nothing whole to compare with.
  const recorded = sent.documents;
  if (!recorded) return;
  if (documents.length !== recorded.length) {
    fail(`The manifest lists ${documents.length} document(s); envelope.sent recorded ${recorded.length}.`, 'document_binding');
  }
  for (const [i, doc] of documents.entries()) {
    if (doc?.canonicalSha256 !== recorded[i]!.canonicalSha256) {
      fail(
        [
          `Document ${i + 1} is not the one sent for signature.`,
          `  envelope.sent ${printable(recorded[i]!.canonicalSha256)}`,
          `  manifest      ${printable(doc?.canonicalSha256)}`,
        ],
        'document_binding',
      );
    }
  }
  result.checks.push(`${documents.length} document(s) are the ones envelope.sent recorded`);
}

// ─── Manifest attachment ─────────────────────────────────────────────────

/** File specification keys pdf-lib's attach() writes for the manifest. */
const MANIFEST_FILESPEC_KEYS = new Set(['/Type', '/F', '/UF', '/EF', '/Desc', '/AFRelationship']);

/** The keys of the embedded-file stream pdf-lib's attach() writes for the manifest, and of its /Params. */
const MANIFEST_STREAM_KEYS = new Set(['/Type', '/Subtype', '/Params', '/Filter', '/Length']);
const MANIFEST_PARAMS_KEYS = new Set(['/Size', '/CreationDate', '/ModDate']);
/** A date as pdf-lib's attach() writes one (`PDFString.fromDate`). */
const ATTACH_DATE = /^D:\d{14}Z$/;

/**
 * The manifest attachment is not stored the way the sealer stores it, so a
 * viewer, or another JSON reader, could extract something other than the
 * manifest that was checked. The message quotes nothing from the PDF but
 * key names, which are `printable`.
 */
export class ManifestEncodingError extends Error {
  readonly code = 'manifest_encoding';
  constructor(message: string) {
    super(message);
    this.name = 'ManifestEncodingError';
  }
}

/**
 * What is wrong with the manifest's embedded-file stream dictionary, or
 * undefined. Every released sealer attached the manifest with pdf-lib's
 * `attach()`, which writes exactly
 *
 *   << /Type /EmbeddedFile /Subtype /application#2Fjson
 *      /Params << /Size n [/CreationDate (D:...Z) /ModDate (D:...Z)] >>
 *      /Filter /FlateDecode /Length n >>
 *
 * with every value direct, and a pdf-lib load and save keeps it so. Anything
 * else is refused, because a viewer decodes the stored bytes by this
 * dictionary: through a /DecodeParms predictor, through /F or /DP where
 * pdf.js reads them in place of /Filter and /DecodeParms, from an external
 * file (/F, /FFilter, /FDecodeParms), through a filter chain, or not at all
 * when /Filter is missing. /Size is what a viewer lists as the file's size.
 */
function manifestStreamProblem(dict: PDFDict, decodedLength: number | undefined): string | undefined {
  const extra = dict.keys().map((k) => k.asString()).filter((k) => !MANIFEST_STREAM_KEYS.has(k));
  if (extra.length > 0) return `its stream dictionary has ${extra.map((k) => printable(JSON.stringify(k.slice(0, 64)))).join(', ')}, which the sealer never writes`;
  if (dict.get(PDFName.of('Filter')) !== PDFName.of('FlateDecode')) return 'its /Filter is not a direct /FlateDecode';
  if (dict.get(PDFName.of('Type')) !== PDFName.of('EmbeddedFile')) return 'its /Type is not /EmbeddedFile';
  if (dict.get(PDFName.of('Subtype')) !== PDFName.of('application/json')) return 'its /Subtype is not application/json';
  const params = dict.get(PDFName.of('Params'));
  if (!(params instanceof PDFDict)) return 'its /Params is not a direct dictionary';
  const extraParams = params.keys().map((k) => k.asString()).filter((k) => !MANIFEST_PARAMS_KEYS.has(k));
  if (extraParams.length > 0) return `its /Params has ${extraParams.map((k) => printable(JSON.stringify(k.slice(0, 64)))).join(', ')}, which the sealer never writes`;
  for (const key of ['CreationDate', 'ModDate']) {
    const date = params.get(PDFName.of(key));
    if (date !== undefined && !(date instanceof PDFString && ATTACH_DATE.test(date.asString()))) return `its /Params /${key} is not a date as the sealer writes one`;
  }
  const size = params.get(PDFName.of('Size'));
  if (!(size instanceof PDFNumber) || (decodedLength !== undefined && size.asNumber() !== decodedLength)) {
    return 'its /Params /Size is not the length of the file it holds';
  }
  return undefined;
}

/**
 * Parse the manifest JSON out of its name-tree entry (see embedded-files.ts
 * for which entry). Throws `ManifestEncodingError` unless the bytes any
 * reader takes from the attachment are the bytes parsed here, and those are
 * the text the sealer signed:
 *
 *   - the stream dictionary is the one the sealer writes
 *     (`manifestStreamProblem`), so every viewer decodes the stored bytes
 *     with one FlateDecode and nothing else;
 *   - the stored bytes are one complete zlib stream (checksum included) and
 *     nothing after it: inflaters differ on a bad checksum and on trailing
 *     bytes, not on a valid stream. Which zlib encoding of the text it is
 *     does not matter, since every inflater reads the same text from it;
 *   - the inflated bytes are exactly `JSON.stringify` of the value they
 *     parse to, in UTF-8, which is how every released sealer wrote the
 *     manifest it signed. The signature is checked over a canonical
 *     re-serialisation of the parsed value, which a text with a duplicate
 *     member name (JSON.parse keeps the last, other readers the first),
 *     other whitespace or another spelling of a string or number shares.
 *     `JSON.stringify(JSON.parse(text)) === text` holds for every text
 *     `JSON.stringify` wrote: parsing keeps member order as written
 *     (integer-like names first, ascending, as the writer also had them)
 *     and each number and string has one spelling. The order of members
 *     is not held to the sealer's: a text with them in another order is
 *     also one `JSON.stringify` writes, every reader takes the same value
 *     from it, and it holds no member, value or byte that is not signed.
 */
function readManifestAttachment(entry: EmbeddedFileEntry | undefined): Manifest {
  if (!entry?.filespec) throw new Error(`${MANIFEST_ATTACHMENT_NAME} not found in PDF attachments`);
  const ef = entry.filespec.lookup(PDFName.of('EF'));
  if (!(ef instanceof PDFDict)) throw new Error('manifest attachment has no /EF');
  const stream = ef.lookup(PDFName.of('F'));
  if (!(stream instanceof PDFRawStream)) throw new Error('manifest attachment has no embedded file stream');
  const refuse = (problem: string): never => {
    throw new ManifestEncodingError(
      `The ${MANIFEST_ATTACHMENT_NAME} attachment is not stored as the sealer writes it (${problem}); a viewer or another tool could extract something other than the signed manifest from it.`,
    );
  };
  const dictProblem = manifestStreamProblem(stream.dict, undefined);
  if (dictProblem) refuse(dictProblem);
  const stored = Buffer.from(stream.contents.buffer, stream.contents.byteOffset, stream.contents.byteLength);
  let decoded: Buffer;
  try {
    const inflated = inflateSync(stored, { maxOutputLength: MAX_MANIFEST_BYTES, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    if (inflated.engine.bytesWritten !== stored.length) refuse('bytes follow the end of its compressed data');
    decoded = inflated.buffer;
  } catch (err) {
    if (err instanceof ManifestEncodingError) throw err;
    return refuse('its data is not one complete zlib stream');
  }
  const sizeProblem = manifestStreamProblem(stream.dict, decoded.length);
  if (sizeProblem) refuse(sizeProblem);
  const manifest: unknown = JSON.parse(decoded.toString('utf8'));
  if (typeof manifest !== 'object' || manifest === null) throw new Error('manifest is not a JSON object');
  if (!Buffer.from(JSON.stringify(manifest), 'utf8').equals(decoded)) {
    refuse('its text is not the text the sealer writes for the manifest it holds: a member is repeated, or the whitespace or the spelling of a value differs');
  }
  return manifest as Manifest;
}

/**
 * The seal attaches the manifest and nothing else. Refuse any other
 * `/Names /EmbeddedFiles` entry, any catalog `/AF` item other than the
 * manifest's file specification, and a manifest file specification that
 * carries anything besides the manifest stream (a second stream under
 * `/EF /UF`, related files, another display name), so no file can be added
 * after sealing or hidden behind the manifest.
 */
function checkAttachments(doc: PDFDocument, files: EmbeddedFiles, manifestIndex: number): void {
  const unexpected = (detail: string): never =>
    fail(`The PDF carries attachments the seal did not add: ${detail}.`, 'unexpected_attachment');
  if (files.malformed) unexpected('the /EmbeddedFiles name tree is malformed');
  const others = files.entries.filter((_, i) => i !== manifestIndex);
  if (others.length > 0) unexpected(others.map((e) => printable(JSON.stringify(e.name ?? '(unnamed)'))).join(', '));
  const filespec = files.entries[manifestIndex]!.filespec!;
  const af = catalogAssociatedFiles(doc);
  if (af && (af.malformed || af.items.length > 1 || af.items.some((item) => !isSameObject(doc, item, filespec)))) {
    unexpected('the catalog /AF lists a file other than the manifest');
  }
  const extraKeys = filespec.keys().map((k) => k.asString()).filter((k) => !MANIFEST_FILESPEC_KEYS.has(k));
  if (extraKeys.length > 0) unexpected(`the manifest file specification has ${extraKeys.join(', ')}`);
  for (const key of ['F', 'UF']) {
    const name = filespec.get(PDFName.of(key));
    if (name !== undefined && decodePdfText(name) !== MANIFEST_ATTACHMENT_NAME) {
      unexpected(`the manifest file specification's /${key} names another file`);
    }
  }
  const efKeys = filespec.lookup(PDFName.of('EF'), PDFDict).keys().map((k) => k.asString());
  if (efKeys.length !== 1 || efKeys[0] !== '/F') unexpected(`the manifest file specification embeds ${efKeys.join(', ')}`);
}

/** Read the signed manifest from a sealed PDF (locates it; checks nothing else). */
export async function extractManifest(pdfBytes: Uint8Array): Promise<Manifest> {
  const doc = await loadPdfWithDecodeLimits(pdfBytes, {
    ignoreEncryption: true,
    maxPages: SEALED_MAX_PAGES,
    maxParseObjects: sealedMaxParseObjects(),
    pageTreeMode: 'sealed',
  });
  const { entries } = listEmbeddedFiles(doc);
  const index = manifestEntryIndex(entries);
  if (index === -2) throw new Error(`more than one attachment is named ${MANIFEST_ATTACHMENT_NAME}`);
  return readManifestAttachment(entries[index]);
}

