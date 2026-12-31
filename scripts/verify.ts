#!/usr/bin/env tsx
/**
 * DocuRidge — verify command.
 *
 * Usage:
 *   npm run verify -- [--strict] [--allow-legacy-manifest] <trust anchors> <sealed.pdf>
 *   node verify.cjs   [same arguments]       (the bundle in the app image; needs only Node)
 *
 * `-` for the file reads the PDF from standard input.
 *
 * Trust anchor (required for a passing result). The manifest inside the PDF
 * names the key that signed it, but anyone can re-sign a forged PDF with their
 * own key, so the key must come from somewhere else:
 *   --fingerprint <hex>      SHA-256 fingerprint of the org's Ed25519 signing key (repeatable)
 *   --pq-fingerprint <hex>   SHA-256 fingerprint of the org's ML-DSA-65 key (repeatable)
 *   --key <file>             a file holding the org's public key PEM block(s), of
 *                            either algorithm: each block's label says which
 *   DOCURIDGE_VERIFY_FINGERPRINT / DOCURIDGE_VERIFY_PQ_FINGERPRINT /
 *   DOCURIDGE_VERIFY_KEY_FILE   env equivalents (comma-separated fingerprints
 *                         allowed). For each algorithm the flags replace the
 *                         environment, and an algorithm no flag covers keeps
 *                         the environment's keys: naming one key on the command
 *                         line never drops the check of the other
 *
 * With an ML-DSA anchor, a document without a matching ML-DSA signature fails
 * (pq_signature_missing, untrusted_pq_key), including every one sealed before
 * the org signed with ML-DSA: whoever can forge Ed25519 signatures could strip
 * the ML-DSA one and present the file as older. The app prints an ML-DSA
 * fingerprint as `ml-dsa-65:<hex>`, which --fingerprint takes as one too; bare
 * hex does not say which algorithm it is of, so give that with its own flag.
 *
 * First checks the file is a single revision whose cross-reference table
 * resolves every object to its one definition (post_seal_revision,
 * duplicate_object, xref_mismatch, pdf_structure otherwise), written in
 * shapes pdf.js reads exactly as pdf-lib does (xref_malformed,
 * stream_framing, name_encoding, object_stream_layout, stream_filter,
 * object_framing, object_generation, number_encoding otherwise; encrypted
 * for an /Encrypt entry; unreferenced_payload, trailer_info for object syntax
 * outside the signed graph), so that
 * what pdf-lib reads below is what a viewer renders. Then reads the embedded
 * `docuridge-manifest.json` from the sealed PDF, requires it to be stored
 * exactly as the sealer stores it (manifest_encoding otherwise: the stream
 * dictionary pdf-lib's attach() writes, one whole zlib stream, the text
 * JSON.stringify writes for the manifest it holds), checks
 * that its signing key is the trusted one, walks the audit chain, recomputes
 * every event hash, verifies every signature, requires the manifest to be the
 * only embedded file (unexpected_attachment, manifest_ambiguous), and recomputes the per-page
 * sealed-content digest with the digest version the manifest declares.
 * The checks live in src/lib/verify/sealed-pdf.ts. It never consults the
 * database.
 *
 * --strict refuses anything older than the current sealed-content digest
 * (version 4): v1 manifests (sealed_content_missing) and digest versions 1,
 * 2 and 3 (sealed_content_legacy_digest). Without it, older seals verify with
 * their own algorithm and the output names the version and what it does not
 * cover (version 3, every seal before 2026-11-21: whether a value is written
 * directly or through a reference).
 *
 * A legacy (v1) manifest has no page-content digest, so it proves nothing
 * about the document body: one lifted from any genuine old PDF onto a forged
 * body passes every other check. That result exits 5 unless the caller opts
 * in with --allow-legacy-manifest (then exit 0, labelled LEGACY MANIFEST).
 *
 * Exit codes:
 *   0  VERIFY OK — every check passed against a trusted key
 *   1  VERIFY FAILED — tampering or a key mismatch; `code:` names which check
 *   2  usage error (bad arguments, unreadable key file)
 *   3  unexpected error
 *   4  VERIFY UNTRUSTED — checks passed, but only against the key embedded in
 *      the document because no trusted key was supplied
 *   5  VERIFY INCOMPLETE — legacy (v1) manifest: audit chain verified against a
 *      trusted key, document body NOT covered; pass --allow-legacy-manifest to
 *      accept it with exit 0
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {
  isPqFingerprint,
  normalizeFingerprint,
  normalizePqFingerprint,
  parsePublicKeyFile,
  verifySealedPdf,
  type TrustAnchors,
} from '../src/lib/verify/sealed-pdf';
import { printable } from '../src/lib/verify/printable';

/**
 * The manifest as the PDF under test holds it. The report below is printed
 * whether or not any check passed, so every field may be missing or of
 * another type, and every value goes through `printable`: a forged manifest
 * must not be able to drive the terminal (clear the screen, print a fake
 * VERIFY OK, conceal the real verdict).
 */
interface ReportedManifest {
  envelope?: { title?: unknown; id?: unknown } | null;
  signedBy?: { fingerprint?: unknown; algorithm?: unknown; pq?: { fingerprint?: unknown } | null } | null;
  documents?: unknown;
  recipients?: { length?: unknown } | null;
  auditChain?: { length?: unknown } | null;
}

const USAGE =
  'Usage: verify [--strict] [--allow-legacy-manifest] [--fingerprint <sha256>] [--pq-fingerprint <sha256>] [--key <org-public-key.pem>] <sealed.pdf | ->\n' +
  '       (at least one trusted fingerprint or key is needed for a passing result)';

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(2);
}

interface Args {
  strict: boolean;
  allowLegacyManifest: boolean;
  path: string;
  trust?: TrustAnchors;
}

function parseArgs(argv: string[]): Args {
  let strict = false;
  let allowLegacyManifest = false;
  const keyFiles: string[] = [];
  const fingerprints: string[] = [];
  const pqFingerprints: string[] = [];
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--strict') strict = true;
    else if (arg === '--allow-legacy-manifest') allowLegacyManifest = true;
    else if (arg === '--key' || arg === '--fingerprint' || arg === '--pq-fingerprint') {
      const value = argv[++i];
      if (!value) usage(`${arg} needs a value.`);
      (arg === '--key' ? keyFiles : arg === '--fingerprint' ? fingerprints : pqFingerprints).push(value);
    } else if (arg.startsWith('--')) usage(`Unknown option ${arg}.`);
    else positional.push(arg);
  }
  if (positional.length !== 1) usage();

  let trust: TrustAnchors | undefined;
  try {
    trust = resolveAnchors({ keyFiles, fingerprints, pqFingerprints });
  } catch (err) {
    usage(err instanceof Error ? err.message : String(err));
  }
  return { strict, allowLegacyManifest, path: positional[0]!, trust };
}

/** The keys of one algorithm, and which flags or variables gave them. */
interface AnchorSet {
  keys: Uint8Array[];
  fingerprints: string[];
  sources: string[];
}
const isEmpty = (set: AnchorSet) => set.keys.length === 0 && set.fingerprints.length === 0;

function readAnchors(from: { keyFiles: [string, string][]; fingerprints: [string, string][]; pqFingerprints: [string, string][] }) {
  const ed: AnchorSet = { keys: [], fingerprints: [], sources: [] };
  const pq: AnchorSet = { keys: [], fingerprints: [], sources: [] };
  for (const [source, value] of from.fingerprints) {
    const set = isPqFingerprint(value) ? pq : ed;
    set.fingerprints.push(set === pq ? normalizePqFingerprint(value) : normalizeFingerprint(value));
    set.sources.push(source);
  }
  for (const [source, value] of from.pqFingerprints) {
    pq.fingerprints.push(normalizePqFingerprint(value));
    pq.sources.push(source);
  }
  for (const [source, file] of from.keyFiles) {
    const keys = parsePublicKeyFile(readFileSync(resolve(file), 'utf8'));
    for (const [set, found] of [[ed, keys.ed25519], [pq, keys.mlDsa65]] as const) {
      set.keys.push(...found);
      if (found.length > 0) set.sources.push(source);
    }
  }
  return { ed, pq };
}

function resolveAnchors(flags: { keyFiles: string[]; fingerprints: string[]; pqFingerprints: string[] }): TrustAnchors | undefined {
  const given = readAnchors({
    keyFiles: flags.keyFiles.map((f) => [`--key ${f}`, f]),
    fingerprints: flags.fingerprints.map((f) => ['--fingerprint', f]),
    pqFingerprints: flags.pqFingerprints.map((f) => ['--pq-fingerprint', f]),
  });
  if (isEmpty(given.ed) || isEmpty(given.pq)) {
    /** A variable's values; one that is set and holds none is an error, not a check left out. */
    const listed = (name: string): [string, string][] => {
      const raw = process.env[name]?.trim();
      if (!raw) return [];
      const values = raw.split(',').filter((v) => v.trim());
      if (values.length === 0) throw new Error(`${name} is set but holds no fingerprint.`);
      return values.map((v) => [name, v]);
    };
    const keyFile = process.env.DOCURIDGE_VERIFY_KEY_FILE?.trim();
    const env = readAnchors({
      keyFiles: keyFile ? [['DOCURIDGE_VERIFY_KEY_FILE', keyFile]] : [],
      fingerprints: listed('DOCURIDGE_VERIFY_FINGERPRINT'),
      pqFingerprints: listed('DOCURIDGE_VERIFY_PQ_FINGERPRINT'),
    });
    if (isEmpty(given.ed)) given.ed = env.ed;
    if (isEmpty(given.pq)) given.pq = env.pq;
  }
  const { ed, pq } = given;
  if (isEmpty(ed) && isEmpty(pq)) return undefined;
  return {
    publicKeys: ed.keys,
    fingerprints: ed.fingerprints,
    pqPublicKeys: pq.keys,
    pqFingerprints: pq.fingerprints,
    source: [...new Set([...ed.sources, ...pq.sources])].join(', '),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const stdin = args.path === '-';
  const path = stdin ? '(standard input)' : resolve(args.path);
  if (!stdin && !existsSync(path)) {
    console.error(`File not found: ${path}`);
    process.exit(2);
  }

  const bytes = readFileSync(stdin ? 0 : path);
  const pdfSha256 = createHash('sha256').update(bytes).digest('hex');

  console.log('DocuRidge audit verification');
  console.log(`  file:        ${path}`);
  console.log(`  size:        ${bytes.length} bytes`);
  console.log(`  file sha256 (informational, not verified): ${pdfSha256}`);
  console.log(`  trusted key: ${args.trust ? args.trust.source : 'NONE SUPPLIED — signatures can only be checked against the key inside the document'}`);

  if (args.trust) {
    const { publicKeys, fingerprints, pqPublicKeys = [], pqFingerprints = [] } = args.trust;
    console.log(`  checking for: ${publicKeys.length + fingerprints.length} trusted Ed25519 key(s), ${pqPublicKeys.length + pqFingerprints.length} trusted ML-DSA-65 key(s)`);
  }

  const result = await verifySealedPdf(bytes, { strict: args.strict, trust: args.trust });
  const manifest: ReportedManifest | undefined = result.manifest;
  if (manifest) {
    const documents: unknown[] = Array.isArray(manifest.documents) ? manifest.documents : [];
    console.log('');
    console.log(`  envelope:    ${printable(manifest.envelope?.title)} (${printable(manifest.envelope?.id)})`);
    console.log(`  signed by:   ${printable(result.embeddedFingerprint ?? manifest.signedBy?.fingerprint)} (${printable(manifest.signedBy?.algorithm)})`);
    const pqFingerprint = result.embeddedPqFingerprint ?? manifest.signedBy?.pq?.fingerprint;
    if (pqFingerprint !== undefined) console.log(`  and by:      ${printable(pqFingerprint)} (ml-dsa-65)`);
    console.log(`  documents:   ${Array.isArray(manifest.documents) ? documents.length : printable(manifest.documents)}`);
    for (const doc of documents as ({ title?: unknown; canonicalSha256?: unknown } | null)[]) {
      if (doc?.canonicalSha256) console.log(`    ${printable(doc.title)}: signed copy sha256 ${printable(doc.canonicalSha256)}`);
    }
    console.log(`  recipients:  ${printable(manifest.recipients?.length)}`);
    console.log(`  events:      ${printable(manifest.auditChain?.length)}`);
    console.log('');
  }
  for (const check of result.checks) console.log(`  ✓ ${printable(check)}`);

  if (!result.ok) {
    console.error('');
    console.error('VERIFY FAILED');
    // A reason may run over several lines, and only the verifier decides
    // where they break: `reasonLines` holds one entry for each line its own
    // code wrote, and a line feed inside an entry (text quoted from the PDF)
    // is printed as an escape. The reason is never split on its line feeds
    // here, which would turn any value a check forgot to escape into lines of
    // the PDF's wording under VERIFY FAILED.
    const reason = result.reasonLines ?? [String(result.reason)];
    console.error(`  reason: ${reason.map(printable).join('\n')}`);
    console.error(`  code:   ${printable(result.code)}`);
    process.exit(1);
  }

  if (result.legacyManifest) {
    console.log('');
    console.log('  ──────────────────────────────────────────────────────────');
    console.log('  WARNING: legacy (v1) manifest — the audit chain above is');
    console.log('  verified, but this manifest carries no page-content digest,');
    console.log('  so the document BODY is NOT covered by this verification.');
    console.log('  Re-seal this envelope to gain body-tamper protection.');
    console.log('  ──────────────────────────────────────────────────────────');
  } else if (result.legacyDigest && result.digestVersion === 1) {
    console.log('');
    console.log('  ──────────────────────────────────────────────────────────');
    console.log('  WARNING: sealed-content digest version 1 — page content');
    console.log('  streams are verified, but nested images and fonts, stream');
    console.log('  dictionaries, annotations, page boxes and /Rotate are NOT');
    console.log('  covered. Edits there would not be detected.');
    console.log('  ──────────────────────────────────────────────────────────');
  } else if (result.legacyDigest && result.digestVersion === 2) {
    console.log('');
    console.log('  ──────────────────────────────────────────────────────────');
    console.log(`  NOTE: sealed-content digest version ${result.digestVersion} — every page's`);
    console.log('  content, resources, annotations and boxes are verified.');
    console.log('  The page tree and the attachment set are not part of this');
    console.log('  older signed digest; they were checked structurally (no');
    console.log('  extra, hidden or re-counted pages; no file besides the');
    console.log('  manifest) instead. Nor does it record whether a value is');
    console.log('  written directly or through a reference (see version 3).');
    console.log('  --strict requires the current version.');
    console.log('  ──────────────────────────────────────────────────────────');
  } else if (result.legacyDigest) {
    console.log('');
    console.log('  ──────────────────────────────────────────────────────────');
    console.log(`  NOTE: sealed-content digest version ${result.digestVersion} — every page's`);
    console.log('  content, resources, annotations and boxes, the page tree');
    console.log('  and the attachment set are verified. This older digest does');
    console.log('  not record whether a value is written directly or through');
    console.log('  a reference: a copy with a mask, shading or function value');
    console.log('  re-spelled the other way matches it too, and some viewers');
    console.log('  (Chrome, Edge) read the two differently. Seals made since');
    console.log('  2026-11-21 sign that as well. --strict requires them.');
    console.log('  ──────────────────────────────────────────────────────────');
  }

  if (!result.keyTrusted) {
    console.log('');
    console.log('  ──────────────────────────────────────────────────────────');
    console.log('  UNTRUSTED: no trusted key was supplied, so the signatures');
    console.log('  above were checked against the public key embedded in this');
    console.log('  PDF. Anyone can re-sign an altered PDF with their own key');
    console.log('  and pass every check above. Obtain the org\'s signing-key');
    console.log('  fingerprint from the org through a channel you trust and');
    console.log('  re-run with --fingerprint <fingerprint> (or --key <file>).');
    console.log(`  Key embedded in this document: ${result.embeddedFingerprint}`);
    if (result.embeddedPqFingerprint) console.log(`  ML-DSA key embedded in it:     ${result.embeddedPqFingerprint}`);
    console.log('  ──────────────────────────────────────────────────────────');
    console.log('');
    console.log('VERIFY UNTRUSTED — key taken from the document; authenticity NOT established');
    process.exit(4);
  }

  const unmatched = args.trust?.fingerprints.filter((fp) => fp !== result.embeddedFingerprint) ?? [];
  if (unmatched.length > 0) {
    console.log('');
    console.log(`  NOTE: trusted as Ed25519 but not a key of this document: ${unmatched.join(', ')}.`);
    console.log('  If one of these is an ML-DSA fingerprint it was not checked: give it with --pq-fingerprint.');
  }
  if (!result.pqKeyTrusted) {
    console.log('');
    console.log(
      result.pqSigned
        ? '  NOTE: the ML-DSA key was not checked against a trusted one (--pq-fingerprint), so this result rests on Ed25519 alone.'
        : '  NOTE: signed with Ed25519 only, as documents sealed before the organisation signed with ML-DSA are.',
    );
  }

  console.log('');
  if (result.legacyManifest && !args.allowLegacyManifest) {
    console.log('VERIFY INCOMPLETE — LEGACY MANIFEST (v1): audit chain verified, document body NOT covered.');
    console.log('  A v1 manifest copied from any genuine sealed PDF onto a forged body passes');
    console.log('  every check above. Re-run with --allow-legacy-manifest to accept it anyway.');
    process.exit(5);
  }
  if (result.legacyManifest) {
    console.log('VERIFY OK — LEGACY MANIFEST (v1): audit chain verified, document body NOT covered');
  } else if (result.legacyDigest && result.digestVersion === 1) {
    console.log('VERIFY OK — LEGACY DIGEST (v1): audit chain and page content streams verified, nested resources/annotations/page boxes NOT covered');
  } else if (result.legacyDigest && result.digestVersion === 2) {
    console.log(`VERIFY OK — DIGEST v${result.digestVersion}: audit chain and every page verified; page tree and attachments checked structurally, not signed`);
  } else if (result.legacyDigest) {
    console.log(`VERIFY OK — DIGEST v${result.digestVersion}: audit chain, every page, the page tree and the attachment set verified; whether a value is written directly or by reference is not signed`);
  } else {
    console.log('VERIFY OK');
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('verify: unexpected error');
  console.error(err);
  process.exit(3);
});
