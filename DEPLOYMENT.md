# DocuRidge — Deployment Notes

This document exists to back the handful of pointers to it scattered across
the codebase (`docker-compose.yml`, `src/lib/mail/allowlist.ts`,
`src/lib/env.ts`, `src/lib/storage.ts`, `SECURITY.md`). It describes only what
the current code does and the seams it leaves for production changes — it is
not a general operations runbook.

## 1. Reverse-proxy placement

The app container has no host port (see `docker-compose.yml`). It is reached
over the `docuridge_proxy_net` Docker network, which the existing `proxy`
container attaches to as an `external: true` network. The upstream `location`
blocks nginx needs are documented as a commented snippet in
`deploy/nginx/docuridge.conf` — copy them into the proxy's `nginx.conf` and
reload nginx; that file also documents the case-canonicalization redirect
DocuRidge needs (`/DocuRidge` vs `/docuridge`) and the trailing-slash gotcha
with Next.js.

The app takes each client's address from exactly one header, and which one
is a matter of configuration, never of what a request carries:

| Your proxy | Settings | The address is |
|---|---|---|
| nginx with the shipped snippet (sets both headers) | none (`TRUSTED_PROXY_HOPS=1`, `CLIENT_IP_HEADER=x-forwarded-for`) | the last entry of `X-Forwarded-For`, which nginx appended |
| a proxy that appends to `X-Forwarded-For` only | none | the same |
| a proxy that sets `X-Real-IP` only | `CLIENT_IP_HEADER=x-real-ip` | `X-Real-IP` |
| another proxy in front of nginx (a CDN) | `TRUSTED_PROXY_HOPS=2` (or more) | that many entries from the right of `X-Forwarded-For` |
| no proxy at all | `TRUSTED_PROXY_HOPS=0` | `unknown` for everyone |

The header that is not believed is not read, so a client cannot change its
address, or hide it, by sending one.

The proxy has to set the header that is believed. The case to watch for is a
proxy that sets only `X-Real-IP` while the app is left at its default: Next
fills the missing `X-Forwarded-For` with the address of whoever connected to
it, which is the proxy, so every client is then seen at the proxy's address.
What you would notice: every audit event and session shows the same private
address (the proxy container's), and the per-address rate limits (sign-in,
registration, password reset, signing links, public forms) are one bucket
for all users, so one busy or hostile client makes everyone see "Too many
requests". The app log says so once per process, as a warning from
`client-address` that names `CLIENT_IP_HEADER=x-real-ip`; set it, or add
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` to the proxy.
(The same warning appears, harmlessly, when a client behind a correctly
configured proxy sends an `X-Real-IP` of its own.) With no proxy and the
default settings, a client can write any address into `X-Forwarded-For`:
set `TRUSTED_PROXY_HOPS=0` if the app is ever reached directly.

## 2. Mail allowlist removal

The allowlist is a code-level gate, not just an env var:

- `isAllowlistEnforced()` (`src/lib/mail/allowlist.ts`) is only `true` when
  `MAIL_BACKEND=smtp_relay`. For any other backend (e.g. `mailhog`), the
  allowlist is not consulted at all.
- When enforced, every outbound address is checked against
  `isAllowedRecipient()`, which reads the comma-separated `MAIL_ALLOWLIST` env
  var. An empty list means nothing sends, even with a valid backend.
- The gate is called from two places: `sendMail()` in `src/lib/mail/index.ts`
  (the actual send path), and `mayMailRecipient()` at four call sites that
  pre-check before doing other work — `src/app/form/[token]/actions.ts`,
  `src/lib/bulk-send/runner.ts`, `src/app/sign/[token]/actions.ts`,
  and `src/app/dashboard/envelopes/[id]/actions.ts`.

To remove the allowlist for full production, both of these must change in the
**same commit**:

1. The env change (e.g. no longer setting `MAIL_ALLOWLIST`, or however the
   deploy chooses to represent "unrestricted").
2. The gate call sites themselves — `isAllowlistEnforced()` /
   `isAllowedRecipient()` / `mayMailRecipient()` calls listed above.

Changing only the env side (for example, setting `MAIL_ALLOWLIST` to something
that matches everything) is explicitly not the intended removal path — the
code gate is the safety net that a misconfigured env var alone cannot disable,
so removing the net has to be a deliberate code change reviewed like any other
security-relevant diff.

## 3. Virus scanning

`scanFile(buffer)` in `src/lib/storage.ts` is a no-op: it returns `'CLEAN'`
unconditionally for every upload. It is called from
`src/lib/envelopes/service.ts` at upload time, and its result flows into the
`ScanStatus` enum and the `DocumentFile.scanStatus` / `scannedAt` columns in
`prisma/schema.prisma`, which already exist to record a real result.

To swap in a real scanner (e.g. ClamAV), replace the body of `scanFile` with a
call to the scanner (over a socket, HTTP, or a CLI invocation) and map its
result to `'CLEAN' | 'INFECTED' | 'ERROR'`. No other code needs to change —
the enum, the column, and the call site are already wired for a real answer.

## 4. SSO / SAML / OIDC

Per-org OIDC SSO ships (`src/lib/auth/oidc.ts`, `/api/auth/sso/login` and
`/api/auth/sso/callback`); SAML, CAS and an `AUTH_STRATEGY=sso_only` switch do
not, so email/password sign-in stays available alongside it.

SSO is off until the operator binds an issuer to an org in
`SSO_TRUSTED_ISSUERS`, as comma-separated `<org-slug>=<issuer-url>` entries
(see `.env.example`). To wire an org:

1. Register a confidential client at the IdP with redirect URI
   `${PUBLIC_URL}/api/auth/sso/callback`.
2. Add `<org-slug>=<issuer-url>` to `SSO_TRUSTED_ISSUERS` and restart. A
   malformed entry stops the app from starting.
3. An admin of that org saves the same issuer, the client ID and the secret
   under Admin → SSO and enables it. Any other org that tries to save the
   issuer is refused.

With several bound orgs the login page shows one button per org and the login
route requires `?org=<slug>`.

## 5. Canonical documents (2026-10)

Every uploaded PDF now gets a canonical copy, stored next to the original and
made at upload time. It is the file signers see and the one the seal is built
from. Rows uploaded before this release have no copy; they are canonicalized
on demand at send, sign or seal, and the backfill does them all at once so a
refusal shows up at deploy rather than in front of a signer.

Run it once after deploying, from `/app` (the PDF worker bundle is found
relative to the working directory):

```sh
docker exec -w /app <app-container> node canonical-backfill.cjs --dry-run
docker exec -w /app <app-container> node canonical-backfill.cjs
```

Flags:

- `--dry-run`: canonicalizes in the worker and reports what a real run would
  do. It writes no file and no database row (item page counts included).
- `--retry-refused`: clears stored refusals first, so those files are tried
  again (for example after a canonicalizer fix). A refusal is never shown to
  a signer, so it is retried under a draft, sent or in-progress envelope; a
  row a finished envelope or a template uses is left alone and reported as
  `skipped_in_use`.
- `--recanonicalize`: also redoes rows whose copy a canonicalizer version below
  the current one wrote. That is told by the version that wrote the copy, not
  by the row's canonical version alone: a copy that has since passed the
  current checks (at a send, a seal or `--recheck`) records the current
  version and is still redone, in whichever order the two flags are run. Use
  it only after a deliberate canonicalizer change. It
  never clears a row a template uses (every envelope made from it shares the
  row) or one any non-draft envelope uses (a signer may already have seen the
  old bytes), checked again in the same statement that clears the row, so an
  envelope sent meanwhile keeps its copy: those are reported as
  `skipped_in_use`, with the envelopes in `inUse`. A copy an earlier version
  wrote is served as it is, and its bytes are never changed; before it is
  sent or sealed it is run through the current checks once (see `--recheck`),
  and a row whose copy passed records version 6 and the current revision of
  its checks from then on (`checksRevision`), with the version that wrote the
  copy kept beside it (in the row's seal cost, as `writtenBy`). (Version 2 runs each page's content as pdf.js runs the original.
  Version 3 reads a `null` page attribute, a widget appearance without
  resources, soft masks and an upload's names as pdf.js does, refuses
  numbers pdf.js reads otherwise and objects pdf.js would read from another
  definition (through the cross-reference data) than pdf-lib, writes an
  appearance many widgets share once, and refuses a copy whose stream data
  outgrows four times its upload (page content that many pages share, which
  each page's form repeats, up to 16 MiB). A version 1 or 2 copy holding a soft mask that would hide the
  stamps is refused when it is sealed, by the seal's own check;
  `--recanonicalize` redoes a draft's copy, so that the refusal comes at send
  instead, before anyone signs. Version 4 ends each page's content form with
  an `n` and refuses a content stream that leaves a path or a text object
  open, or runs a `Do` with a path open, which pdf.js carries into the
  content after it. A version 1 to 3 copy holding such a stream is refused
  when it is sealed, by the same check; `--recanonicalize` moves that refusal
  to send for drafts. Version 5 also refuses content pdf.js clips otherwise
  than other viewers: a `W` with no path, a `Do` inside a text object, an
  `ET` with no `BT`, `d0`/`d1` outside a Type3 glyph's first operator, a
  glyph (or a Form XObject its font's `/Resources` reach) that runs
  `BT`/`ET`, a glyph that runs `Do` when its font has no `/Resources` of its
  own, a glyph that draws outside its `d1` box, and a Type0 font with a
  Type3 descendant. It refuses content tokens pdf.js reads leniently and
  PDFium otherwise: a number with an exponent (`2e2`), a sign after its first
  character or doubled, or a second decimal point, and a token run into the
  next one; inline-image dictionaries are held to the Image XObject rules
  below, and may hold no indirect reference and no /SMask. A version 1 to 4 copy holding any of these is refused when it is
  sealed, in the same way. Version 5 copies also drop /OC from every Form and
  Image XObject, and optional content PDFium would hide with every group on
  is refused as `hidden_layers`. An uncoloured tiling pattern whose cell sets
  a colour or colour space or runs `Do`, `sh`, `gs`, an inline image or text
  (one that only builds and paints paths, such as TikZ hatching, is
  accepted), a malformed soft mask, an XObject /Subtype, /Group or /OC
  pdf.js rejects, and an Image XObject with an inline-image abbreviation as a
  key, an `/ImageMask` that is not a direct boolean, no `/ColorSpace` when it
  is not an image mask (unless its first filter is JPXDecode), a mask
  `/Decode` other than `[0 1]` or `[1 0]`, a `/Decode` that does not fit its
  colour space component by component, a colour-key `/Mask` array that does
  not, or any `/Mask` or `/SMask` on an image mask, and a transparency group's
  `/I` or `/K` or a shading's `/Extend` that is not a direct boolean, is
  refused at upload, and at seal time for a copy of any version. Version 5 also decodes
  every Flate, LZW, ASCIIHex, ASCII85 or RunLength image at upload and refuses
  one pdf.js would drop; a version 1 to 4 copy's images are decoded when it
  is sealed, and refused in the same way. That decoding is bounded, every
  stage of a filter chain counted: a copy whose images decode past 2 GiB is
  refused at upload, and so is a version 1
  to 4 copy when it is sealed; and the older copies of one envelope
  may decode 8 GiB of images in all in one seal, both readings of version 6
  counted (so about 4 GiB of Flate or LZW image data, and up to about 40 s
  of the seal job's 60 s for scans that deflate poorly), past which the seal
  is refused at once rather than timing out on every retry. Version 5 also runs pdf.js's
  evaluator over every page of the copy and refuses one where pdf.js drops
  the rest of a content stream at an operator it throws on (a pattern colour
  naming no pattern, `TJ` with a number, `EI` without an inline image),
  draws a Type3 glyph empty, which other viewers draw, or sets an uncoloured
  tiling pattern with no colour (`/Pattern cs /P0 scn`), which its canvas
  cannot paint; a version 1 to 4 copy is run through the same check when it
  is sealed, and refused in the same way. Version 6 refuses more that pdf.js
  and PDFium (Chrome, Edge) read differently; SECURITY.md section 3.5 gives
  each rule and why. In content: operands the two pair with operators
  differently (a keyword pdf.js does not know after operands, an operator
  with too few or too many, an operand of the wrong kind, a `null`), a soft
  mask set inside a text object that runs a text object of its own, a colour
  operator whose colour space or operands the two read differently, and an
  inline image whose dictionary, data or end they do. In data: a Flate or
  LZW stage the two decode differently, in any stream, image or inline
  image; a stream that is not an image under a filter not all viewers
  decode; an image, mask or soft mask with less data than its dictionary
  sizes; an image filter anywhere but last. From pdf.js's own reading of
  the copy: a tiling pattern, colour space, ExtGState or image it drops or
  replaces, a shown glyph it outlines otherwise than the embedded font
  program, and text that clips in a font it has no outlines for. Version 6
  also rewrites every `/ICCBased` colour space to the space pdf.js reads it
  as, so a copy version 6 writes holds no ICC profile (a row that records
  version 6 may still hold an earlier copy that passed its checks, profile
  and all): a file with an honest
  profile (Adobe RGB, a press CMYK profile) is sealed in the device colours
  the signing page always showed. A version 1 to 5 copy is run through all
  of these checks before it is sent or sealed, and refused in the same way;
  it keeps its profiles, each of which must be a gray or RGB profile that
  PDFium converts close to the device colours the signing page shows (a
  CMYK profile, a lookup-table profile, an RGB profile whose primaries lie
  far enough past sRGB's that PDFium brings to one colour what a signer
  sees as two, such as Adobe RGB, Display P3, ProPhoto or a wide-gamut
  display's, and a linear or otherwise far-off tone curve are refused: such
  a document is uploaded again, and the new copy holds the device space.
  The profiles of sRGB's primaries pass, and so do Apple's Generic RGB
  Profile and the Color LCD profile of a panel about sRGB's size. A phone
  photograph or a camera JPEG usually carries Display P3 or Adobe RGB, so
  an envelope already sent with one in it is among those `--recheck`
  reports). Rules that read dictionaries, and at most the small streams
  a dictionary names (a pattern's cell, a function's samples, a lookup
  table, a profile), run at every seal on copies of any version; a mesh
  shading's vertices are read with the stream data, when a copy is
  written and at the seal of an older copy only. The dictionary rules: `/F`, `/DP`, `/FFilter` or `/FDecodeParms` on a
  stream, an LZW `/EarlyChange` other than 0 or 1, a `/BitsPerComponent`
  other than 1, 2, 4, 8 or 16, the numbers of patterns, forms, shadings,
  functions and Type3 fonts, a tiling pattern's cell that names resources
  the pattern does not hold, and the colour-space, calculator-function,
  shading and transfer-function rules (among them a `/CalRGB` space that is
  not sRGB by its numbers, a `/Lab` space whose white is neither D50 nor
  D65, a spot colour over another spot colour, a tint transform or shading
  function whose inputs and results do not fit its use, a function whose
  `/Range` only PDFium clamps to, and a sampled function of several inputs
  that the two interpolate differently, which Ghostscript writes when it
  converts a page with two or more spot inks that mix). These checks add time to a seal of
  older copies; `--recanonicalize` moves their refusals to send for drafts.
  After an upgrade to version 6 every stored copy is an older copy, so the
  documents of every envelope already sent meet the version 6 checks before
  it seals: one whose copy fails cannot be sealed, and has to be sent again
  with the document uploaded anew. Run `--recheck` after the upgrade to
  learn which those are before their signers finish. A template's row, and
  any row an envelope already sent uses, is never redone, so a new envelope
  made from such a template is checked when it is sent. Upload now costs more for content-heavy
  files as well: a copy whose content decodes to 160 MiB takes about 24 s of
  the upload job's 30 s (`PDF_JOB_TIMEOUT_UPLOAD_MS`), 21 s before.)
- `--recheck`: also runs the current checks on every stored copy that is
  kept as it is and whose row does not record them at their current
  revision: one an earlier version wrote, and one version 6 wrote or checked
  under an earlier revision of its checks (every such copy without
  `--recanonicalize`; with it, the ones it reports `skipped_in_use`). This
  is the check that sending an envelope with the document, or sealing one,
  runs first. A copy that passes is reported `rechecked` and recorded as
  checked (its row records version 6 and `checksRevision`, the current
  `COPY_CHECKS_REVISION`; its bytes are not touched), so no send or seal
  checks it again until the revision is raised. The revision is raised
  whenever the version 6 checks change what they refuse; every version 6
  copy stored before 2026-11-22 records none, so after deploying this, or
  any release that raises it, run `--recheck` to learn which envelopes
  already out hold a copy the current checks refuse before their signers
  finish (each passing copy otherwise costs one check job at its next send
  or seal). A copy that fails is
  reported `copy_refused` with the kind of fault in `fault`
  (`draws_differently`, `graphics_state`, `stops_drawing`), and `items`
  lists the envelopes that hold it: none of them can be sealed. The sender
  has to void each, upload the document again and send it again; a template
  needs its document replaced. A refused copy and its row's version are left
  as they are; the verdict is noted beside the row's seal cost (as
  `copyCheck`), so that later sends, seals and public-form posts are answered
  from it without another worker job. So is a decode or complexity limit the
  copy is over (the sender keeps being told which limit), and so is a check
  that started and gave no
  verdict (a timeout, out of memory, a crash): a send or seal may try it once
  more at once, and after a second such attempt in a row none runs it again
  until a wait has passed (5 minutes, doubling with each attempt, up to a
  day); meanwhile the sender is told that the check could not be completed
  and roughly when it can run again. Jobs started by public-form posts are
  counted apart and never lengthen that wait. `--recheck` itself always
  checks such a copy again, so run it after
  raising a limit or a time limit that a copy failed on. Each
  copy is checked in a worker job of its own, under the seal job's time
  limit (`PDF_JOB_TIMEOUT_SEAL_MS`), with its bytes counted against
  `PDF_RESIDENT_BYTES`. With `--dry-run` the verdicts are the
  same and nothing is recorded.
- `--verify`: instead of canonicalizing, reads every stored canonical copy
  and checks it against the sha256 its row records. Rows without a copy are
  counted as `unsettled` and not listed. It never changes a row.
- `--repair` (only with `--verify`): canonicalizes the original of each copy
  found `missing` or `mismatch` again and writes the file only when the
  result is byte for byte the copy the row names (canonicalization is
  deterministic); otherwise it reports `repair_mismatch` and writes nothing.
  A copy an earlier canonicalizer version wrote cannot be made again byte for
  byte, so it is reported `not_reproducible` without trying (restore it from
  a backup), whether or not its row has since been recorded as checked. It never changes a row. With `--dry-run` it reports
  `would_repair`.

```sh
docker exec -w /app <app-container> node canonical-backfill.cjs --verify
docker exec -w /app <app-container> node canonical-backfill.cjs --verify --repair
```

It processes one document at a time and is safe to run again; a finished row
costs no job.

**Reading the report.** One JSON line per source document, then a summary line
(`"summary": true`) with the counts. It lists ids, envelope statuses and
titles only: never PDF content, a hash of an original or a storage path.

- `status`: `ok` (copy made now), `already` (had one), `refused` (the
  canonicalizer will not accept the file; `key` says why, for example
  `hidden_layers`), `skipped_in_use` (a flag asked to clear the row, but an
  envelope listed in `inUse` forbids it), `rechecked` and `copy_refused`
  (`--recheck`: a copy not recorded at the current checks revision passes,
  or fails, the current checks; `fault` says how it fails), `busy` (the PDF worker was full;
  run again), `error` (`error` is a fixed category: `worker_crashed`,
  `worker_timeout`, `worker_out_of_memory`, `qpdf_missing`, `unavailable`,
  `unexpected_path` or `internal`; check the app logs).
- `items`: every envelope item that uses the document, with its envelope id,
  the envelope's status and the item title.
- `pageCountFixed`: items of draft, sent or in-progress envelopes (or
  templates) whose stored page count differed from the canonical count; the
  item is updated to the canonical count.
- `pageCountDiffers`: items of finished envelopes whose stored page count
  differs; reported only, never changed.
- `fieldsOutOfRange`: fields placed on a page past the canonical page count.
  Review these envelopes by hand (sending such an envelope is refused).

With `--verify`, `status` is `verified`, `missing`, `mismatch`, `repaired`,
`would_repair`, `repair_mismatch`, `not_reproducible`, `busy` or `error`; `found` says what a
repair started from.

The exit code is non-zero if any row ended `busy`, `error` or `copy_refused`
(with `--verify`, also any copy still missing, changed or unrepaired), or 2
for an unknown flag or combination.

**Refused rows.** A refused document in a `DRAFT` envelope is harmless: the
sender sees the reason when they try to send. A refused document in a `SENT`
or `IN_PROGRESS` envelope cannot be sealed: contact the sender, or void the
envelope and send it again with a replacement PDF (flattened, or printed to a
new PDF). Refused documents in finished envelopes need no action.

A worker timeout or out-of-memory is not a refusal: nothing is stored, the
row reports `error` (`worker_timeout` or `worker_out_of_memory`), and the
next run, send, sign or seal tries the document again. Run the backfill again
when the host is quieter; a document that times out every time needs a
larger `PDF_JOB_TIMEOUT_UPLOAD_MS` (the canonicalize job's limit) or a
replacement.

## 6. Upgrading an instance whose secrets may be refused (2026-11)

From this release the container does not start unless `SESSION_SECRET`,
`JWS_SIGNING_TOKEN_SECRET` and `JWS_RESET_TOKEN_SECRET` are each the output
of a random generator, in a form one writes: hex, base64 or base64url,
base32, letters and digits, or a UUID (SECURITY.md §3.9). `BOOTSTRAP_TOKEN`
is held to the same test, but stops the start only while `/setup` has not
been completed. These will be refused:

- an instance set up from the old `.env.example` with those lines left as shipped;
- secrets someone typed, including passphrases of words (passphrases are not
  supported: most are refused, some are not, depending on their words);
- a random secret that has punctuation or spaces in it, such as a password
  manager makes with symbols switched on. It is not weak, but it is not in an
  accepted form, and it will have to be replaced like the others.

Find out before the deploy, not from a container that will not start.

### 6.1 Check the running instance first

The check ships in the new image, but it is one self-contained file and runs
in the old container, against the environment that container really has.
Nothing here restarts or changes the running app, no secret is printed, and
no file is left in your checkout.

```sh
# 1. Build the new image under a tag of its own. The running container keeps its image.
git pull
docker build -t docuridge_app:next .

# 2. Copy the checker from the new image into the running (old) container.
#    The new image's container is created, never started.
docker create --name docuridge_next docuridge_app:next
docker cp docuridge_next:/app/boot-secrets.cjs - | docker cp - docuridge_app:/tmp/
docker rm docuridge_next

# 3. Run it there.
docker exec docuridge_app node /tmp/boot-secrets.cjs --check
```

Each of the four secret lines reads one of the following, and a last line
says whether every other setting would load (`Other settings: ok`, or one
`Setting REFUSED.` line per setting the new release will not start with; see
6.6). The command exits 0 when nothing would stop the start, 1 otherwise. It
only reports: it starts and stops nothing.

| Line | Meaning |
|---|---|
| `ok (in use: the value set in the environment)` | Your `.env` value passes. Nothing to do. |
| `not set, and nothing is stored …` | The line is empty in `.env`. Nothing to edit, but know what it has meant: the old release made up a new value at every start and kept it only in memory, so with an empty `JWS_SIGNING_TOKEN_SECRET` every restart has been killing the signing links sent before it. The upgrade is one more such restart: links sent since the last one die with it, and their signers need new ones (6.4). From then on the value is generated once, kept in `/data/secrets`, and survives restarts. An empty `JWS_RESET_TOKEN_SECRET` does the same to pending reset and verification links. |
| `REFUSED. …` | The new release will not start with this value. The line says why. Rotate it (6.3). |
| `NOT USABLE. …` (bootstrap token only) | Stops the start only if `/setup` was never completed. If it was, nothing to do; emptying the line tidies it up. |

If you cannot build yet, this catches the template-comment case only (not
typed secrets), on any release:

```sh
docker exec docuridge_app sh -c 'for n in SESSION_SECRET JWS_SIGNING_TOKEN_SECRET \
  JWS_RESET_TOKEN_SECRET BOOTSTRAP_TOKEN; do
  printenv "$n" | grep -q "[#[:space:]]" && echo "$n: TEMPLATE TEXT"; done; true'
```

### 6.2 What rotating each secret breaks

Rotate only what was refused. A secret that passes stays as it is.

| Secret | What stops working when it changes | What to do afterwards |
|---|---|---|
| `JWS_SIGNING_TOKEN_SECRET` | Every signing link already sent, and every access-code unlock in progress. | On each envelope that is out for signature, use **Resend signing links** (6.4). Recipients enter their access code again. |
| `JWS_RESET_TOKEN_SECRET` | Password-reset and email-verification links not yet used. | Users request a new link. |
| `BOOTSTRAP_TOKEN` | Nothing once `/setup` has been completed. Before that, the old token. | If setup is pending, read the new token (README, Quick Start). |
| `SESSION_SECRET` | Nothing. Sessions are random IDs kept in the database. | Nothing. |

Signed-in users stay signed in. Completed envelopes, sealed PDFs, the audit
chain and the org signing key are not affected by any of the four.

### 6.3 Order of steps

1. Run the check in 6.1. If nothing is refused and `JWS_SIGNING_TOKEN_SECRET`
   is not reported as "not set", deploy as usual and go to step 7. If it is
   "not set", nothing needs editing, but do steps 2, 3 and 6 to 8: this
   restart kills the links sent since the last one.
2. If `JWS_SIGNING_TOKEN_SECRET` is refused, pick a quiet time and warn the
   admins of every organisation on the instance: the signers of each envelope
   that is out for signature (the envelope list, filtered to In progress)
   will need new links, and only that organisation's own people can send
   them (6.4).
3. Keep what a rollback needs (6.5): back up the database and the data
   volume as before any deploy, and

   ```sh
   cp -p .env .env.before-rotation
   docker tag docuridge_app:latest docuridge_app:before-rotation
   ```

4. Edit `.env`. For each refused secret, either leave the line empty
   (`NAME=`, nothing after the `=`, no comment on the line) to have a value
   generated and kept on the data volume, or set it to the output of
   `openssl rand -base64 32`. Nothing else is accepted: not a value composed
   by hand, not a passphrase, not one with punctuation (SECURITY.md §3.9).
5. Check the edited file before anything is restarted. The checker from 6.1
   reads the file from standard input, judges the four lines as Compose will
   deliver them, and prints no value:

   ```sh
   docker exec -i docuridge_app node /tmp/boot-secrets.cjs --check-env-file - < .env
   ```

   Go on only when no line says `REFUSED` (the command then exits 0). A
   refused value found now costs nothing; found at the next step it leaves
   the site down, restarting in a loop, until `.env` is fixed.
6. Deploy: `docker compose -p docuridge up -d --build`. Watch
   `docker compose -p docuridge logs -f app`. `secrets checked` means the
   step passed. `refusing to start` names the secret, the reason and the
   remedy; fix `.env`, repeat step 5 against a copy of the checker
   (`docker run --rm -i --entrypoint node docuridge_app:latest boot-secrets.cjs --check-env-file - < .env`),
   and run `up -d` again.
7. Confirm from inside the new container:
   `docker compose -p docuridge exec app node boot-secrets.cjs --check`.
   Four `ok` lines and no `WARNING`.
8. Give the waiting signers new links (6.4), and tell anyone waiting on a
   password-reset link to request a new one. From here on a rollback of the
   secret would kill the links you have just sent.
9. If a refused value was text from the old template (the check said
   `starts with "# "` or `is example text`), the instance ran with public
   secrets: read SECURITY.md §3.9.2 for what to review, in particular who
   completed `/setup`.
10. When you are satisfied, remove what the procedure left behind:
    `docker image rm docuridge_app:next docuridge_app:before-rotation`, and
    delete `.env.before-rotation` (it holds the old secrets).

### 6.4 Giving signers new links after a rotation

A rotated `JWS_SIGNING_TOKEN_SECRET` kills every outstanding signing link at
once. Nothing re-sends them automatically: that would mail people outside
your organisation on a restart. And there is no operator-wide resend: the
operator of the instance cannot do this for the organisations on it. For each
envelope that is out for signature, **its sender, or an admin of its own
organisation**, opens the envelope and clicks **Resend signing links**. No
one else is offered the button, and another sender of the same organisation
is refused. As the operator, your part is to tell every organisation's admins
that their open envelopes need it.

What the button does:

- It mails a new link to every signer the envelope is waiting on: all who
  have not signed when it was sent to everyone at once, the one whose turn it
  is when it goes in order (later signers get theirs when their turn comes,
  as always). It asks for confirmation first.
- Each of them is mailed once. Anyone who was sent an invitation, a link or a
  reminder in the last 10 minutes is left alone, so a second click, or two
  people clicking at the same moment, mails no one twice.
- A signer whose email the mail server did not accept is named. Nothing
  changed for them: no new link reached them and the one they had is as it
  was (dead, after a rotation). Click again, or use **Send reminder**, to try
  them again; they are not held back by the 10 minutes.
- If the envelope is voided, declined or expires while the mails are going
  out, the rest are not sent.
- It takes at most 45 seconds, however many signers there are and however
  slow the mail server is: mails go out 8 at a time, none is started after 30
  seconds, and a batch in which none got through ends the run. Whoever was
  not reached is named, with their links untouched; click again to continue.
  The envelope page shows the outcome of the last run (who was mailed, whose
  mail failed), also after a reload.
- An envelope allows this 3 times in any 24 hours. After that it is refused
  with a message saying so, and **Send reminder** still works.
- Each mail is recorded in the envelope's audit trail with the signer it went
  to and the user who asked for it. On an envelope whose trail is full, only
  signers who can still have a mail recorded are mailed; the others are
  named, their links are unchanged, and if those no longer work the envelope
  has to be voided and sent again as a new copy.

**Send reminder** is not a substitute for a whole envelope: it mails one
recipient per click, the first whose email failed and otherwise the first who
has not signed, so on an envelope sent to everyone at once it keeps choosing
the same one. Like this button, it is offered only to the envelope's sender
and its organisation's admins, and refused to anyone else.

### 6.5 Rolling back

A refused value needs no rollback: fix `.env` and start again (steps 5 and
6). To return to the previous release for any other reason, before step 8:

```sh
cp -p .env.before-rotation .env
docker tag docuridge_app:before-rotation docuridge_app:latest
docker compose -p docuridge up -d --no-build
```

The old secrets are back, so the links sent before the rotation work again.
Know what you are returning to: if those secrets were refused because they
are public or guessable, the instance is exposed again for as long as it
runs this way (SECURITY.md §3.9.2). Values the new release generated stay in
`/data/secrets`; the old release ignores them and the new one finds them
again at the next upgrade. A release in between that changed the database
schema needs its database backup restored as well; this one changes none.

After step 8, do not roll the secret back: the links sent in 6.4 were made
with the new one. Roll back the image only, keeping the new `.env`.

Later, a stored secret can be rotated by deleting its file in `/data/secrets`
with the container stopped and starting again (a new one is generated), or
by setting a value in `.env`. A value in `.env` wins over a stored one;
`--check` warns while both exist and differ, because emptying the `.env`
line again would bring the stored value back.

### 6.6 Upgrade hazards in this release

What can stop the container, lock users out or change what they see when an
existing instance moves to this release. Check each before the deploy.

**Stops the container at start**

- [ ] **Secrets.** `SESSION_SECRET`, `JWS_SIGNING_TOKEN_SECRET` and
  `JWS_RESET_TOKEN_SECRET` with a space or punctuation in them, typed words,
  or text from the old template (also `BOOTSTRAP_TOKEN`, while `/setup` is
  pending). The check in 6.1 finds them; 6.3 is the procedure.
- [ ] **Settings are validated at start.** A value the app used to choke on
  only when a request needed it now stops the container, for example
  `SMTP_RELAY_ALLOW_INVALID_CERT=1` (must be `true` or `false`),
  `MAX_UPLOAD_BYTES=25MB` (a number of bytes), `LOG_LEVEL=INFO` (small
  letters). The check in 6.1 lists each as `Setting REFUSED.`; a setting
  written empty (`NAME=`) means its default and is fine.

**Locks users out if the proxy is not as the snippet has it**

- [ ] **Client address.** The address is now taken from one header only: by
  default the entry the proxy appends to `X-Forwarded-For` (§1,
  `deploy/nginx/docuridge.conf`). A proxy that sets `X-Real-IP` and does not
  append to `X-Forwarded-For` needs `CLIENT_IP_HEADER=x-real-ip`; without it
  every client is seen at the proxy's own address and all of them share one
  rate-limit bucket. The symptom is 429 on login and on signing for everybody
  at once, the same private address on every new audit event, and one warning
  in the app log naming the setting. With no proxy at all, set
  `TRUSTED_PROXY_HOPS=0`.

**Must be changed in nginx before the deploy**

- [ ] **Upload timeouts (§7).** The builder (`= /DocuRidge/dashboard/envelopes/new`)
  and signing (`^~ /DocuRidge/sign/`) locations need `proxy_send_timeout` of
  at least 140s and `proxy_read_timeout` of at least 250s. With the 60s/120s
  most configs inherit, a Save/Send that waits for body room and then runs
  to its deadline gets 504 from nginx while the app still creates and sends
  the envelope, and a retry sends it twice.

**Works unchanged, but is not fully in force until nginx is changed**

- [ ] **Request body limits (§7).** The app's own limits (1 MiB by default,
  more on the builder, signing, bulk-send and AI routes) apply whether or not
  nginx is changed, so nothing breaks if nginx still allows `50m` everywhere.
  The per-address connection and request limits are nginx's, and are not in
  force until the snippet's `limit_conn` / `limit_req` lines are added.

**Defaults that changed**

- [ ] `SEAL_MAX_IMAGE_PIXELS`: the default goes from 67,108,864 to
  112,000,000, and it now counts the pixels of the images as stored. Signature,
  initials and drawing images are scaled down to a fixed size when they are
  accepted, so an envelope needs far fewer pixels than before; nobody is newly
  refused. A value set lower in `.env` still applies.
- [ ] Request bodies in flight are bounded together
  (`BODY_IN_FLIGHT_MAX_BYTES`, 256 MiB; `BODY_IN_FLIGHT_PER_ADDRESS_BYTES`,
  100 MiB): past its address's share an upload is answered 503 with
  `Retry-After`; past the whole app's figure it waits for room, up to 130 s.
- [ ] A builder preview may take 60 s in all and a Save/Send 100 s
  (`BUILDER_SAVE_TIMEOUT_MS`); a request body is held at most 120 s, then
  its request is cut off. Raise nginx's timeouts on the two upload locations
  (§7, step 3).

**Limits users will notice**

- [ ] At most 100 recipients on one envelope.
- [ ] At most 20 forwards of one completed envelope in any 24 hours.
- [ ] A field value is matched against its validation pattern only up to 256
  characters (`.env.example`, pattern fields).
- [ ] Bulk sends queue: a job that cannot start waits its turn (first come,
  first served across organisations); a user has one job running or waiting
  at a time, and a job is refused when the waiting places are full.
- [ ] At most 10 webhook subscriptions per organisation
  (`WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG`).
- [ ] "Resend signing links": 3 times per envelope in 24 hours, sender or org
  admin only (6.4).
- [ ] Stamps: the distinct stamp images of one envelope may hold at most 24
  megapixels together as they are saved (`IMAGE_SET_LARGE_MAX_PIXELS`, in
  `src/lib/signing/image-set.ts`; each image is still held to 8 MiP). A Save
  with three stamps near that size (for example three 2900x2900 scans) is
  refused with "The stamp images on this envelope take too much room
  together"; before, the seal's 112 MP limit accepted it. Scaling the stamp
  images down fixes it. The check runs when the builder saves, so an envelope
  saved before is not affected until it is saved again.

**Changes envelopes already in flight**

- [ ] **Conditional routing settles on an empty source.** A recipient whose
  routing condition names another recipient's field is now decided as soon
  as that field's owner has signed (or was skipped), reading a field left
  empty as empty: a recipient conditional on `equals 'yes'` is moved to
  SKIPPED when the owner signs and leaves the field blank, and their signing
  link stops working. Before, such a recipient stayed pending until the field
  held a value, which after its owner signed it never would. In a parallel
  envelope a recipient who already holds an invite can be skipped this way.
  The skip is recorded in the audit chain like any other
  (`recipient.skipped_by_condition`); nothing is lost and the seal is
  unaffected.

## 7. Request body limits (2026-11)

The app holds a request body to a limit set by its path, from the declared
`Content-Length`, before anything reads it (`src/lib/net/body-limits.ts`,
applied at the HTTP server by `src/lib/net/body-admission.ts` and again in
`src/middleware.ts`): 50 MiB for the envelope builder
(`/dashboard/envelopes/new`, signed in), 36 MiB for the signing page
(`/sign/<token>`: the larger of `SEAL_MAX_IMAGE_BYTES` and
`MAX_ATTACHMENT_BYTES`, plus 4 MiB), 2 MiB for bulk send, about 6 MiB for AI
field suggestions, and 1 MiB for everything else. A larger body gets 413; a
body with no `Content-Length` (chunked) gets 411. Before this, Next held a
copy of any body up to 50 MB sent to any path, read or not.

The bodies in flight are also bounded together, since the large limits are
granted on what can be seen without a database (any session cookie; anything
shaped like a signing token): a request declaring more than 64 KiB is
admitted only while the declared bytes in flight stay within
`BODY_IN_FLIGHT_MAX_BYTES` (256 MiB) for the whole app and
`BODY_IN_FLIGHT_PER_ADDRESS_BYTES` (100 MiB) for its client address. One
that would take its address past its share (counting what that address has
waiting) is answered `503` with `Retry-After: 5` at once. One that does not
fit the whole app's figure waits for room, unread, up to 130 s, then gets
the same 503; room goes first to the address that has held least lately,
and 36 MiB (one signing body) is kept for requests other than the builder's,
so a signer never waits on builder requests. Each body is held at most
120 s after it is admitted (`BUILDER_SAVE_TIMEOUT_MS` + 20 s); past that its
request is cut off and its room given to whoever waits. The builder's own
limits end its work first: a preview has 60 s in all (one flatten job's
30 s wait and 30 s time limit; a 100-page document flattens in 9.5 to 12 s),
a Save/Send 100 s (`BUILDER_SAVE_TIMEOUT_MS`; it flattens each document again,
one after another, so 100 s is about eight 100-page documents, or the
roughly 1,000 pages of text the envelope's 256 MiB cap admits), and every wait
and job inside is cut to the time left. One that runs out is answered "ran
out of time preparing your documents" and holds nothing more. Size the
container's memory for twice the first figure on top of everything else
(Next's copy of a body, and the decoded form of one an action is reading).
The client address is the one `TRUSTED_PROXY_HOPS` yields, counted as its
block like the per-IP rate limits (an IPv6 address by its /64, or by the
shorter `CLIENT_IPV6_PREFIX`; an IPv4 address, also written as `::ffff:...`,
as itself); with no believable address every client shares one 100 MiB.

**The builder and sign paths need nginx `proxy_send_timeout` of at least
140s and `proxy_read_timeout` of at least 250s** (the two upload locations of
the snippet, step 3 below). The app's wait for body room (130 s) and the
Save/Send deadline (100 s, plus the writes after it) are sized on that
assumption. With nginx's usual 60s/120s, nginx answers 504 while the app is
still working: a Save/Send that then finishes creates and sends the envelope
anyway, and a sender who retries after the 504 sends a second one. Raise both
with `BUILDER_SAVE_TIMEOUT_MS`.

**What to change in an existing nginx config.** The snippet in
`deploy/nginx/docuridge.conf` used to set `client_max_body_size 50m` on every
`/DocuRidge` location. The app's own limit now protects it either way, but
nginx still reads and spools up to its limit before the app can refuse, so:

1. In the three existing locations (`= /DocuRidge`, `= /DocuRidge/`,
   `^~ /DocuRidge/`), change `client_max_body_size 50m;` to `1m`.
2. Inside `location ^~ /DocuRidge/ { ... }`, add the four nested locations
   from the snippet (`= /DocuRidge/dashboard/envelopes/new` at `50m`,
   `^~ /DocuRidge/sign/` at `36m`, `^~ /DocuRidge/dashboard/bulk-send` at
   `2m`, `= /DocuRidge/api/ai/field-suggestions` at `7m`). Nested locations
   inherit the headers and timeouts, but **not** `proxy_pass` and **not** the
   `set $docuridge_app ...` line: each must repeat both. Without the `set`,
   the variable is empty there and every request to those paths (every
   signing page among them) answers 500, although `nginx -t` passes.
3. In `http { }`, add the `map $binary_remote_addr $docuridge_client_block`
   and `map $request_method $docuridge_upload_key` blocks and the
   `limit_conn_zone` / `limit_req_zone` lines, and the `limit_conn` /
   `limit_req` lines in the two upload locations as the snippet has them.
   (A config that keys `$docuridge_upload_key` on `$binary_remote_addr`
   counts every IPv6 address apart, so one host with a /64 had unlimited
   allowances: key it on `$docuridge_client_block`, the IPv4 address or the
   first 64 bits of an IPv6 one.)
   They count uploads (POSTs) only, per client: 4 at once on the
   builder and 6 on the signing page, 60 a minute with a burst of 30. The
   signing page takes its 36 MiB without a login; these are what bound how
   much of that one client can send at once (6 x 36 MiB spooled by nginx).
   Those two locations also raise `proxy_send_timeout` to 140s and
   `proxy_read_timeout` to 250s: an upload may wait up to 130 s for room
   with its body unread (nginx's send stalls meanwhile) and then run for up
   to 120 s, and with the 60s/120s inherited from the main location nginx
   would answer 504 first. Raise them with `BUILDER_SAVE_TIMEOUT_MS`.
   Page loads are deliberately not counted: a signing page fetches up to 25
   documents at once, over HTTP/2 nginx counts each as a connection, and
   several signers may share one office address. A signer posts only a
   handful of times (consent, an access code, an attachment per upload
   field, the submission). Tune the numbers to your users.
4. Keep `proxy_request_buffering` at its default (on): nginx then always
   sends the app a `Content-Length`, which the app requires.
5. Check it for real, not only with `nginx -t`:
   `node deploy/nginx/check-snippet.mjs` (or, for your own copy of the
   snippet's two sections in the same commented form,
   `node deploy/nginx/check-snippet.mjs /path/to/copy`). It serves the
   snippet from a private nginx on 127.0.0.1 with a stand-in upstream,
   requests every location with GET and POST, sends a body just under and
   just over each limit, loads a signing page's 25 documents at once, and
   stops both servers. It needs `nginx` on the PATH and skips, saying so,
   where there is none.
6. `nginx -t`, then reload, then load a signing page and the builder.

If you raise `SEAL_MAX_IMAGE_BYTES` or `MAX_ATTACHMENT_BYTES`, the app's
limit for the signing page follows (up to 50 MiB); raise the `36m` to match.


## 8. Flattened canonical copies (canonical version 7, 2026-11)

New uploads are flattened: every page is drawn by a pinned WebAssembly build
of PDFium at 200 DPI and the canonical copy (what signers see and what is
sealed) is built from those pictures, losslessly. SECURITY.md §3.5 states the
guarantee and its limits. What an operator notices:

- **A second worker bundle.** `npm run build` also writes
  `dist/pdf-flatten-worker.cjs` (`scripts/build-pdf-flatten-worker.mjs`),
  which embeds the PDFium WebAssembly; the image copies it to
  `/app/pdf-flatten-worker.cjs` beside `pdf-worker.cjs`, and PDFium's licences
  to `/app/licenses/pdfium/`. The build stops if `vendor/pdfium` does not
  match the SHA-256 pinned in `src/lib/flatten/pdfium-pin.ts`, and the worker
  checks the embedded bytes again each time it starts PDFium. `/readyz` runs a
  smoke job in each bundle, so an image without the flatten bundle, or with
  other WebAssembly in it, is not ready. A deployment that sets
  `PDF_WORKER_ENTRY` finds the flatten bundle beside it
  (`pdf-flatten-worker.cjs` in the same directory), or sets
  `PDF_FLATTEN_WORKER_ENTRY`.
- **Larger copies and downloads.** A flattened copy is about 0.25 MB a page
  of text, 0.4 to 1 MB a page with pictures, about 1.5 MB a page of a
  greyscale scan and 8 to 14 MB a full-page photograph: on the test corpus the
  median copy was about 1.5 times its upload and a 100-page text document
  24 MB (6.6 MB uploaded). Plan storage under `UPLOADS_DIR` and sealed files
  accordingly; the builder downloads each copy for review, and signers
  download it to view it.
- **Limits.** A flattened copy may hold at most 2 MiB of image data a page on
  average, at least 48 MiB whatever its page count, and never more than
  `PDF_MAX_SEAL_BYTES` (unchanged, 128 MiB: about 500 pages of text, 80 pages
  of greyscale scans, 9 page-sized photographs); `PDF_MAX_ENVELOPE_SEAL_BYTES`
  is unchanged (256 MiB), and sealing a flattened envelope of 150 MB took
  1.1 s at a peak of about 720 MB resident. PDFium's memory is capped by
  `PDF_FLATTEN_WASM_MB` (default 512); a flatten job holds that (plus up to a
  fifth on its last growth), `PDF_WORKER_HEAP_MB`, and about three times its
  copy: about 1.5 GiB at worst at the defaults (0.6 GiB at most on the test
  corpus), in the child. `PDF_RESIDENT_BYTES` counts only the copy the app
  holds after the job (reserved at `PDF_MAX_SEAL_BYTES` before it starts, as
  for every upload); the child's memory is bounded by the slots
  (`PDF_WORKER_CONCURRENCY`) and these caps. Two flatten jobs at their worst
  and a full resident budget come to about 4 GiB with the app, inside
  docker-compose.yml's `mem_limit` of 6g (raised from 4g for this release): raise
  it, or lower `PDF_FLATTEN_WASM_MB`, before raising the concurrency. Flatten jobs are `prepare` work under the
  per-organisation shares of the worker slots and the resident budget; the
  version 6 copy a seal makes of a row with none runs as the seal's own work.
  The upload job's time limit (`PDF_JOB_TIMEOUT_UPLOAD_MS`, unchanged at
  30 s) covers 100-page documents (9.5 s for 100 pages of text, 12 s for 100
  mixed pages, in the sandboxed worker) and
  about 300 pages of text; raise it for longer documents. The decode ceilings
  (`PDF_MAX_DECODED_*`) and the form caps (`PDF_MAX_FORM_*`,
  `PDF_MAX_ANNOTATIONS`) no longer apply to uploads (PDFium reads the upload,
  not pdf-lib); they still bound the seal, `npm run verify`, Type3 font reads
  and the checks of older copies.
- **New refusals.** A PDF that holds a font it does not embed is refused
  (`unembedded_font`, with the font's name), unless PDFium draws the font
  with its standard faces: the 14 standard fonts, and Arial, Times New Roman
  and Courier New, which Office often leaves out. Every font in the file is
  checked, including in patterns, soft masks and Type3 glyphs, and a
  composite (CID) font must be embedded whatever its name; fonts used only
  for invisible OCR text are not held to it. An XFA form is refused
  (`xfa_form`), and so is a page side over 14,400 points or under 3 points,
  or a page scaled by a /UserUnit (`page_size`); the page editor refuses a
  /UserUnit page too. The version 6 refusals for visible annotations, hidden layers
  and forms that ask to be redrawn no longer occur: PDFium's own drawing of
  them is what the sender reviews.
- **The uploaded original** is offered as a separate download, labelled as
  not the signed record, to senders and signers (it holds the text a
  flattened copy does not). It is served from the original's file, which was
  already kept, whole: hidden layers and comments, attachments, earlier
  revisions and metadata in it go with it, and the label says so.
- **Older copies are not touched.** Rows of version 6 and earlier keep their
  copies and every check they had. A row with no copy at all (from before
  canonical copies) gets one the version 6 way when its envelope is sealed,
  and when the backfill reaches it under an envelope already sent; a new
  `canonicalizeV6` job in the main bundle does it. `canonical-backfill --recanonicalize`
  flattens the copies no sent envelope or template uses; a copy of version 6
  or earlier can no longer be made again, so `--verify --repair` reports a
  missing one as `not_reproducible`.
- **Upgrading PDFium** is a deliberate commit that bumps the canonical
  version (`vendor/pdfium/README.md`).

## 9. Release notes (2026-11-29)

What users and operators will notice when an instance moves to this release
from the one of 2026-11-22 (§6.6 lists that release's own hazards, which
still apply to an instance older than it). Nothing here stops the container
at start, needs a new setting, or needs nginx changed; there is no database
migration.

**Limits users will notice**

- [ ] Conditions and formulas may chain through at most 100 references (a
  field reading a field that reads another, and so on; `MAX_RULE_CHAIN_LINKS`
  in `src/lib/fields/rules.ts`; a routing condition is not counted as a link).
  A longer chain is refused at Save and at send (clones, templates, bulk
  sends and the API too) with "Some conditions or formulas rest on a chain of
  more than 100 references". An envelope already sent with a longer chain is
  signed and sealed as before.
- [ ] The signing page may be loaded 30 times a minute per recipient
  (`signing_page` in `src/lib/ratelimit.ts`); past that it says the link has
  been opened too many times and to try again in a minute.
- [ ] **Busy answers from password hashing.** Sign-in, registration, email
  verification, password reset and setup share `ARGON2_CONCURRENCY` hashing
  slots; at most 32 requests now wait for one (16 per form), none longer than
  5 s, and from 2 slots up one is kept for sign-in. A request that gets no
  slot is answered "DocuRidge is busy. Try again in a moment." It is never
  answered as a wrong password and costs the account no lockout attempt.
  Under ordinary load nobody sees it; a burst of one form (for example a
  reset link posted over and over) now meets it instead of delaying every
  sign-in.
- [ ] **Reset links are claimed once.** Completing a password reset is limited
  per client (`password_reset_complete`, at `RL_LOGIN_PER_MIN`; past it "Too
  many reset attempts. Try again later.") and claims the link before the new
  password is hashed: of several submissions of one link at once, the first
  sets the password and the rest are told "This reset link is invalid or has
  expired." A claim whose hash is refused as busy, or whose write fails, is
  given back, so the link still works for a retry.

**Changes what the sealed file shows**

- [ ] **An optional INITIALS (or SIGNATURE) box left empty now seals empty.**
  A field draws only the mark its signer adopted for that kind. Before, a
  signer who adopted a signature and left an optional INITIALS box empty had
  their signature drawn into it in the sealed PDF, though their signing page
  showed it empty (and the reverse for initials only). Signings recorded
  before the two marks were captured apart (whose `recipient.signed` event
  records neither `hasDrawnInitials` nor `hasTypedInitials`, which every
  signing has recorded since May 2026) keep the old fallback, so their
  re-seals draw as before. Files already sealed are unchanged.

**Refusals operators may see**

- [ ] The seal now also holds an envelope's routing mode, each recipient's
  signing order and each field's default to what the audit chain recorded
  (SECURITY.md, "The chain commits to what was signed"). Rows changed with no
  event, for example edited in the database, refuse the seal and the next
  correction or reassignment (`envelope.seal_failed`, `reason: 'binding'`;
  "what this envelope stores is not what its audit trail recorded"), exactly
  as a changed value always has. The application itself never changes them
  after send, so envelopes left alone seal as before. On an envelope sent
  before this release only the routing mode is held (its send recorded it);
  its signing order and defaults are held once a change of recipients
  records them.
- [ ] A repeat download (the same user and file again within the chain's
  window) that overlaps another download of the same file, or follows one
  the server could not serve, is checked with the audit chain again before
  it is sent: it is recorded in its own right, refused 409 where a first
  download would be, or, when the chain cannot answer at once (an envelope
  being sealed, or its audit chain busy for more than a second), answered
  503 with `Retry-After` and nothing sent. Retrying succeeds.

## 10. Release notes (2026-12-02)

What users and operators will notice when an instance moves to this release
from the one of 2026-11-29 (§9). Nothing here needs a new setting or an
nginx change. There is one database migration, applied by the entrypoint as
usual: `20261202000000_session_credential_tag` adds a nullable column to
`session` and fills it for every existing session from its account's current
password. It rewrites no table and signs nobody out.

**Sign-in and sessions**

- [ ] **A password change ends every session made under the old password.**
  Each session now records which password it was made under (`credentialTag`)
  and is refused once the account's password changes, whatever the order of
  events; a sign-in that was still being checked when the password was reset
  ends without a session. A completed reset revokes sessions in the same
  write as the new password. SSO sessions end on a password change too.
- [ ] **Busy answers from a held account row.** Sign-in and email
  verification reserve their lockout attempt before they wait for a hashing
  slot, and stop waiting for the account's row after 1 s
  (`LOGIN_ATTEMPT_LOCK_TIMEOUT_MS`). Past that they are answered "DocuRidge
  is busy. Try again in a moment." at no cost in attempts. A busy answer for
  a hashing slot gives the reserved attempt back.
- [ ] Saving a signer's adopted marks as their default signature happens
  after the signing commits and is best effort: if it fails, the signing
  stands and the default is not updated.

**Formulas**

- [ ] A formula that cannot be read as written (for example `SUM(...)`, `%`,
  `^`, an unclosed or empty `{}`) is refused at Save and at send, and by
  clone, save as template and every use of a template (public forms, bulk
  send, the API): "A formula cannot be read as written (…). Correct the
  formula, or clear it." A template already holding one can't be used until
  it is fixed.
- [ ] A formula is still typed in at most 2,000 characters, and is now
  also held to 18,000 characters as stored (each reference to a field is
  stored as its 25-character id) and an envelope's formulas to 100,000
  characters in all; Save checks the formulas as they will be stored. A
  formula nested more than 100 deep works out to nothing. An envelope sent
  before this release whose formulas hold more than 100,000 characters has
  none of them read, at every step alike (each works out to nothing).

**Corrections and the seal**

- [ ] **Some corrections are refused after a signing.** Replacing,
  reassigning or removing a recipient is refused, with nothing changed, when
  it would change which fields a recipient who has already signed (or been
  skipped) was shown, or what one of their formulas worked out to: for
  example removing a copy recipient whose dropdown decides whether a signer's
  box appears, or renaming one whose name a signer's condition reads. The
  message says to void the envelope and send a corrected copy. Corrections
  that change nothing a settled recipient saw (a mistyped address, say) go
  through as before.
- [ ] A signer whose conditions read another recipient's fields may be told
  the sender changed another recipient while they were signing, and to sign
  again.
- [ ] Each signing now records which of its fields it showed, and each send
  or correction records every recipient's routing condition. The seal refuses
  (`envelope.seal_failed`, `reason: 'binding'`, `differs: ['fields shown']`
  or `['routing conditions']`) where the rows no longer give those; a routing
  skip whose condition differs from the recorded one is not taken and the
  envelope stays in progress. Signings and sends recorded before this release
  are drawn and routed as before.

## 11. The database: its password and its port (2026-12)

**The password.** `.env.example` used to ship a fixed `POSTGRES_PASSWORD`
(and repeated it in `DATABASE_URL`), and `docker-compose.yml` published
Postgres on the host's loopback interface, so on a deployment that kept
that line any local user or process of the host could log in to the
database as its superuser. Now:

- `POSTGRES_PASSWORD` has no value in the template, and Compose refuses to
  run any command on `docker-compose.yml` while it is empty
  (`required variable POSTGRES_PASSWORD is missing a value`).
- The postgres service refuses to start with a password a template in this
  repository ever shipped (`SHIPPED_DATABASE_PASSWORDS` in
  `src/lib/secret-check.ts`), and the app refuses a `DATABASE_URL` whose
  password is one of them: the entrypoint stops the boot naming
  `DATABASE_URL`, never its value. `boot-secrets.cjs --check-env-file .env`
  reports both lines before you recreate anything.
- A password that is not the output of a generator, or that has characters
  a URL must escape (Compose puts it into `DATABASE_URL` as it is), is
  reported as a WARNING at every boot and by `--check` and
  `--check-env-file`, never refused: Postgres was created with it, and
  refusing a password that works would only stop the app.

Use `openssl rand -hex 32`. Postgres reads `POSTGRES_PASSWORD` only when it
creates the database, so changing the line in `.env` later does not change
the database's password. To change it on a running instance, inside a quiet
window:

```bash
pw=$(openssl rand -hex 32)
printf "ALTER USER CURRENT_USER PASSWORD '%s';\n" "$pw" | docker compose -p docuridge exec -T postgres \
  sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
# Put the same value on the POSTGRES_PASSWORD line of .env (no quotes, no comment), then:
docker compose -p docuridge exec -T app node boot-secrets.cjs --check-env-file - < .env
docker compose -p docuridge up -d --no-deps --force-recreate app
```

(Inside its container Postgres trusts its own socket, so `psql` there needs
no password.) The app connects with the new `DATABASE_URL` once it is
recreated; between the `ALTER USER` and that, it cannot open new
connections.

**The port.** Postgres has no host port any more: the app reaches it over
`docuridge_internal`, and nothing else needs to. Back it up and inspect it
from inside its container:

```bash
docker compose -p docuridge exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > docuridge.dump
docker compose -p docuridge exec postgres sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"'
```

An operator who does need it on the host adds `docker-compose.db-port.yml`
(`127.0.0.1:${POSTGRES_HOST_PORT:-54317}`, as before), on the command line or
for every command with `COMPOSE_FILE=docker-compose.yml:docker-compose.db-port.yml`
in `.env`. Every local user and process of the host can then try the
password, so it must be a generated one.

**Upgrading.** Recreating the postgres container is what removes the port:
`docker compose up -d --no-deps app` (the usual app-only deploy) leaves the
running postgres container, and its port, as they are. The next
`docker compose up -d` that touches postgres recreates it without the port
(its data volume is kept; the app is briefly without its database). If
anything on the host connects to `127.0.0.1:54317` (a backup job, a
monitoring probe, an inventory that lists the port), move it to
`docker compose exec` first, or add `docker-compose.db-port.yml` before that
recreate.

## 12. Storage: budgets, the free-space reserve and reclaiming (2026-12)

Every organisation's files share the data volume, which by default also
holds the database, the signing keys and the generated secrets, and
registration is open. Before this release nothing bounded what was stored:
a template's canonical copies are up to 128 MiB each however small the
upload, each envelope made from it gets a sealed file of its own on
completion, and a public form makes and sends one for every visitor. Nothing
was ever removed either. Now (`src/lib/storage-quota.ts`,
`src/lib/storage-reclaim.ts`):

**An organisation's budget** (`STORAGE_ORG_QUOTA_BYTES`, 20 GiB by default).
What it holds is what is on disk under its directories (uploads and canonical
copies, sealed files, attachments) plus, from the moment an envelope is sent
until its sealed file is written, what that file will take: its documents'
recorded stream bytes, 64 KiB, and 2 KiB a page (the measured overhead of a
sealed file over its documents is 5 to 30 KiB). An upload (the builder's Save
and Send, adding a document, cloning), a recipient's attachment, and a send
(from the dashboard, the API, bulk send or a public form) that would take it
past the budget is refused before anything is written, with a message that
says so. A bulk send is judged whole when it is started: a job whose rows
would not all fit, each counted at its template's sealed size, is refused
before any row is sent, with how much it needs and how much is left. A seal
is never refused for the budget: it was counted when its envelope was sent,
so a signed envelope is never left unsealed for it.

The default is sized so that an active organisation does not reach it for
years: sealed files are kept for good (they are records), and an envelope of
a few MB is a few MB more each time. It is not what protects the disk; the
reserve below is. Production use at the time of writing is a few MiB per
organisation.

*Raising or lowering it.* Set `STORAGE_ORG_QUOTA_BYTES` for every
organisation, or give named ones a budget of their own with
`STORAGE_ORG_QUOTAS` (`<slug or id>=<bytes>`, comma-separated; `0` stores
nothing more), then recreate the app container; `storage-admin.cjs usage`
shows each organisation's use against its budget. A malformed value stops
the container at boot.

```
STORAGE_ORG_QUOTAS=finance=107374182400,abusive-org=0
```

*When an organisation reaches it.* Its uploads, attachments, sends and bulk
sends are refused with a message that names the allowance; everything
already sent goes on being signed and sealed, and its documents stay
readable. Lowering the budget below what an organisation holds removes
nothing. It gets room back by deleting drafts and templates it no longer
needs (their documents are removed at once), or from the operator: a larger
budget, or a sweep (below).

**The volume's reserve** (`STORAGE_FREE_RESERVE_BYTES`, 2 GiB by default).
Uploads, attachments and sends must leave the reserve free plus the room
every envelope awaiting its seal will take, so those envelopes can always be
sealed; seals must leave half the reserve, which is the database's. Under it,
those requests are refused (retryable: the API answers a send 503) and
`/readyz` reports `"storage": "low"` while staying ready, since signing and
sealing go on. Watch for it, and size the reserve to your volume: the default
is for a small disk, and a large one may want more.

**Reclaiming.** Deleting drafts and templates now removes the documents only
they held, at once, and the organisation's count drops with them. A document
another row still names (the same bytes uploaded again, a template's
document that sent envelopes use) is kept, and nothing a sent envelope that
is not closed holds, no sealed file and no audit event is ever removed.
The rest is the operator's, with `storage-admin.cjs` in the app container:

```bash
# What each organisation holds and has awaiting seals, against its budget; the volume's state.
docker exec -w /app <app-container> node storage-admin.cjs usage
# What a sweep would give back; then do it.
docker exec -w /app <app-container> node storage-admin.cjs sweep
docker exec -w /app <app-container> node storage-admin.cjs sweep --apply
# With a retention rule: also what only envelopes voided, declined or expired 365 days ago hold.
docker exec -w /app <app-container> node storage-admin.cjs sweep --closed-older-than-days 365 --apply
# Remove every stored file of an abusive organisation (and switch its public forms off).
docker exec -w /app <app-container> node storage-admin.cjs purge-org <slug> --apply
```

A sweep removes: documents only deleted drafts and templates hold (any left
behind, and those deleted before this release), leaving a file used in the
last hour; files no row names, once a day old (a save that failed after
writing, a seal whose row never committed), and staged `.partial` files once
an hour old. There is no retention rule by default: the documents and
attachments of voided, declined and expired envelopes are kept until a sweep
is run with `--closed-older-than-days`. They can never be signed or sealed,
but they are records; choose the period your organisation keeps such records
for. Their rows and audit events stay, so the envelope's history is intact;
its documents can no longer be opened. `purge-org` leaves the organisation's
rows, members and audit events, marks its document rows deleted and removes
its files: its envelopes can no longer be signed, sealed or read. Set its
budget to 0 first, or it can store again.

**Upgrading.** No migration and nothing to do: existing organisations get the
default budget, and every one in production is far under it. The first sweep
after the upgrade finds the documents of drafts and templates deleted before
it. The deploy's `canonical-backfill.cjs` run skips document rows marked
deleted, whose files reclaiming may have removed.

What this does not do: count an organisation's database rows (bounded per
organisation by the caps on envelopes, fields and audit events), or tell many
organisations made by one person apart. The reserve keeps those from filling
the volume, and `usage` shows who holds what.

## 13. Release notes (2026-12-06)

What users and operators will notice when an instance moves to this release
from the one of 2026-12-02 (§10). Every new setting is optional and has a
default. Two database migrations are applied by the entrypoint as usual:
`20261206000000_envelope_item_title_length` cuts any document name longer
than 255 characters and adds a CHECK for it, and
`20261206000000_org_stamp_image_bytes` adds the `org_stamp_usage` table and
fills it from the stamps already stored. Neither rewrites an existing table.

**Before you start the new release**

- [ ] **Database password.** The app refuses to start when `DATABASE_URL`
  carries a password an env template once shipped, and the postgres service
  refuses one when it is next created (§11). Check first:
  `node boot-secrets.cjs --check-env-file - < .env` in the new image. A weak
  but unshipped password only logs a warning.
- [ ] **Postgres host port.** `docker-compose.yml` no longer publishes the
  database port. A deploy that recreates only the app (`up -d --no-deps app`)
  leaves the running database and its port as they are; the next time the
  postgres service is recreated, the port goes away unless you opt in with
  `docker-compose.db-port.yml` (§11).

**Sign-in**

- [ ] Wrong passwords lock out only the client that sent them (its address
  block, or a browser the account has signed in from before), after
  `LOCKOUT_MAX_ATTEMPTS` checks in two consecutive windows. Every unknown
  client together has an account-wide limit: 10 checks in 15 minutes, then a
  30-minute lock. A stranger with many addresses can still hold that lock
  for browsers the owner has never used; a password reset gets the owner in.
- [ ] A new httpOnly cookie, `docuridge_trusted_browser` (90 days), marks a
  browser that signed in, verified an email or completed a reset. It is tied
  to the account's current password.

**Limits users may meet** (each refused with a message saying what to do)

- [ ] A document name is at most 255 characters; an envelope at most 50
  recipients; a field at most 50 options. A signer's or public-form email at
  most 320 characters.
- [ ] Saving or using templates: 20 a minute per user and 60 per
  organisation, one at a time per user, at most 3 copies at once in the
  process and 1 per organisation (an API call may get 503 with
  `Retry-After`). An organisation keeps at most `ORG_MAX_TEMPLATES` (500)
  templates and `ORG_STAMP_IMAGE_MAX_BYTES` (1 GiB) of stamp images.
- [ ] Folders: at most `FOLDER_MAX_PER_ORG` (500) per organisation, 20 new a
  minute per user. Past 50, the sidebar links to a new Folders page and the
  folder picker searches.
- [ ] Pipeline CSV export: 6 a minute per user, one running per user and
  two per organisation (429 past that). The CSV is unchanged.
- [ ] The envelope Activity tab shows 50 events a page.
- [ ] Public-form changes on a template: 20 a day and 500 in all.
- [ ] AI field suggestions: one call at a time per user,
  `DOCURIDGE_AI_ORG_PER_HOUR` (300) an hour per organisation and
  `DOCURIDGE_AI_PER_HOUR` (1500) for the deployment;
  `DOCURIDGE_AI_CONCURRENCY` (2) calls at once.
- [ ] **Storage.** Each organisation may hold `STORAGE_ORG_QUOTA_BYTES`
  (20 GiB; per organisation with `STORAGE_ORG_QUOTAS`), counting what is
  stored plus what each sent envelope will add when sealed, and every upload,
  attachment and send must leave `STORAGE_FREE_RESERVE_BYTES` (2 GiB) free on
  the volume. A send over the quota is refused (400), one on a nearly full
  volume answered 503; a bulk send is checked whole before its first row.
  Seals are never refused for storage. Deleting a draft or template now
  removes its files. `storage-admin.cjs` reports usage, sweeps unreferenced
  files and recounts stamp usage (§12).

**Signing and the sealed file**

- [ ] Field defaults and read-only are allowed only on TEXT, NUMBER,
  JOB_TITLE, PHONE, COMPANY, ADDRESS, DROPDOWN, RADIO and DATE (a DATE
  default must be `YYYY-MM-DD`); anything else is refused at save, send,
  clone and template use. DATE fields show as `YYYY-MM-DD` on the signing
  page.
- [ ] A NOTE is shown on the signing page in the lines the seal will draw,
  and listed in full; the seal shrinks a long note to fit instead of cutting
  it.
- [ ] The seal draws nothing from a recipient who did not sign (CC, viewer,
  skipped), and a signer's sender-placed NOTE, STAMP, LINE or read-only text
  only where every other signer's page showed it; signers now see other
  signers' sender content, read-only. On an envelope where someone signed
  before this release, other signers' sender content is not drawn. A re-seal
  of a completed envelope follows the new rule; files already sealed are
  unchanged.
- [ ] A few signings made before 2026-12-02 whose conditions rest on a
  formula the 2026-12-02 limits read differently now refuse the seal
  (`binding`), with a message to void and send a copy.
- [ ] Stamp images on the signing page load as separate image requests
  (counted against `document_read`). A seal that cannot get memory at once is
  retried automatically for about 16 minutes before it needs "Retry sealing".

**Sharing**

- [ ] Share links to sealed documents are listed on the envelope page for
  those who may revoke them (an admin, the envelope's sender, the member who
  forwarded the link) and can be revoked (`envelope.share_revoked`).
- [ ] "Send reminder" is owner-scoped like "Resend signing links": a SENDER
  may remind only on envelopes they sent.
- [ ] The forward email names the member who forwarded it (or "A DocuRidge
  user"), not the envelope's creator.
- [ ] A webhook receiver that answers `101 Switching Protocols` now fails
  the delivery (and counts toward suspension).

## 14. ML-DSA-65 signatures on seals (manifest version 4)

From this release every seal is signed with an ML-DSA-65 key as well as the
Ed25519 one ([SECURITY.md](SECURITY.md) §3.6). One migration,
`20261230000000_sealed_document_pq_key`, adds a column with a constant
default to `sealed_document`; no row is rewritten. Documents already sealed
are not changed and verify as before.

**Before deploying**

- [ ] Give relying parties the new verifier (`verify.cjs`, README). An older
  one refuses a version 4 file with `manifest_hash`, as if it were altered.
- [ ] Back up the database and the key volume.

**After deploying, before anything is sealed**

```bash
# Create the ML-DSA key of each organisation that already signs, and print its fingerprint.
docker exec -w /app <app-container> node signing-keys.cjs create-pq
# Every key of every organisation, as the key volume holds it.
docker exec -w /app <app-container> node signing-keys.cjs list
```

- [ ] Back up the key volume again: the backup above does not hold the new
  keys. An organisation that first signs later gets its ML-DSA key at its
  first seal, so keep the key volume in the regular backups.
- [ ] Publish each ML-DSA fingerprint wherever the Ed25519 one is published,
  with its `ml-dsa-65:` prefix, and say from which date documents carry it.

A seal needs both keys, and nothing is sealed with Ed25519 alone. If an
organisation's ML-DSA key file is missing or does not match its row, an
envelope whose last recipient signs keeps every signature but stays in
progress, marked as not sealed. Restore the file, then press "Retry sealing"
on each such envelope: this failure is not retried by itself.

`verify` reads manifests up to 64 MiB. An instance that raised
`AUDIT_CHAIN_SEAL_MAX_BYTES` near or past that could seal an envelope that
`verify` refuses as `manifest_encoding`.

**Rolling back** the app is safe for the database (the older app ignores the
column) and for documents sealed before. Version 4 documents sealed in the
meantime are still valid, and still need the new verifier.
