<p align="center">
  <img src="public/docuridge-wordmark.png" alt="DocuRidge" width="420" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/docuridge-Self_Hosted_E_Signature-2544FB?style=for-the-badge&labelColor=0A163F" alt="DocuRidge" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-v1.0-2544FB?style=flat-square" alt="v1.0" />
  <img src="https://img.shields.io/badge/license-GPL--3.0-2544FB?style=flat-square" alt="GPL-3.0" />
  <img src="https://img.shields.io/badge/stack-Next.js%2015%20%7C%20Postgres%2016%20%7C%20Prisma-0A163F?style=flat-square" alt="Stack" />
  <img src="https://img.shields.io/badge/crypto-Argon2id%20%7C%20Ed25519%20%7C%20JWS-34d399?style=flat-square" alt="Crypto" />
</p>

<p align="center">
  <strong>Self-hosted e-signature platform with a cryptographic audit ridge.</strong><br/>
  Drop it on your own infrastructure. Sign documents, seal them, verify them — without ever sending data to a SaaS.<br/><br/>
  <a href="#quick-start">Quick Start</a> · <a href="#features">Features</a> · <a href="#audit-chain--seal-verification">Audit Chain</a> · <a href="SECURITY.md">Security</a>
</p>

<p align="center">
  <img src="docs/media/builder-overview.png" alt="DocuRidge envelope builder — recipients, fields palette, sequential routing, and a live PDF with color-coded signature fields placed for two recipients" width="900" />
</p>

---

## Why

Most e-signature platforms are SaaS — they're expensive, opaque, and store every document you've ever signed on infrastructure you don't control. For organizations that handle FERPA / HIPAA / GDPR-adjacent paperwork, that's a real problem; for individuals, it's a quiet one.

DocuRidge is what you get if you decide the e-signature stack should live next to everything else you self-host: same Docker network, same backups, same threat model. A **ridge** is a tamper-evident chain — every state-changing event hashed, signed with an org-scoped Ed25519 key, and chained by `prev_hash`. The sealed PDF embeds the manifest as a PDF attachment, the audit log as a human-readable final page, and the cryptographic chain head in the document hash. One command (`npm run verify <pdf>`) re-walks the ridge and tells you whether anything has been touched since the seal.

---

## How It Works

```
Upload PDFs --> Place Fields --> Send Envelope --> Recipient Signs --> Seal & Verify
```

1. **Sender uploads** one or more PDFs. Size + MIME validated, SHA-256 hash recorded, virus-scan extension point documented. Each upload is flattened: every page is drawn by a pinned WebAssembly build of PDFium at 200 DPI, and the copy signers see and the seal is built from holds those pictures, losslessly, so every viewer of the signed file draws the same pixels. A PDF that uses a font it does not include (other than the standard fonts and Arial, Times New Roman and Courier New) is refused with a clear message. The uploaded file stays available as a separate download for its text, labelled as not the signed record. See SECURITY.md §3.5.
2. **Drag-and-drop fields** onto each page: signature, initials, date, text, number, checkbox, radio, dropdown, name, email, phone, address, company, formula, attachment, approve / decline, note, line, stamp, drawing. Multi-select toolbar, per-recipient assignee chip, per-field conditional logic.
3. **Add recipients** with sequential or parallel routing. New roles supported: APPROVER, WITNESS, IN_PERSON_SIGNER. Conditional routing skips a recipient unless an earlier field has the trigger value.
4. **Send the envelope.** Each recipient gets a time-bounded JWS signing link bound to the envelope and that recipient's record. Issuing a new link — a reminder, or a reassignment to a different person — immediately invalidates the previous one; the current link stays usable until they sign, decline, or it expires.
5. **Recipient signs** at their unique URL — UETA/ESIGN-aware consent, in-browser PDF preview, multi-font typed signatures (Caveat, Dancing Script, Great Vibes, Sacramento), drawn signatures with quadratic-curve smoothing, drawing fields for freeform marks.
6. **Audit events fire** at every step — `envelope.sent`, `recipient.viewed`, `recipient.signed`, `envelope.completed`. Each is hashed, Ed25519-signed, and chained.
7. **Final seal**: signatures stamped onto the PDF, audit page appended, signed JSON manifest embedded as a PDF attachment, document hash recorded in the chain head.
8. **Verify any time**: `docker compose -p docuridge exec -T app node verify.cjs --fingerprint <Ed25519 key fingerprint> --pq-fingerprint <ML-DSA key fingerprint> - < sealed.pdf` checks the signing keys against the fingerprints you supplied, re-walks the chain, recomputes the per-page content digests recorded in the signed manifest, verifies every signature, exits non-zero on any tamper. PDFs sealed before this check was added carry a v1 manifest, which does not cover the document body: `verify` exits 5 (`VERIFY INCOMPLETE — LEGACY MANIFEST`) unless you pass `--allow-legacy-manifest` — re-seal to get body-tamper protection.

---

## Features

### Documents & Fields
- **PDF editing before sending**: rotate pages or the whole document, reorder/delete pages, add text/highlights, undo and cancel. Existing fields follow page changes; edited PDF bytes are saved through the usual upload flow. See [usage and supported PDFs](docs/pdf-preparation.md).
- **AI: Suggest fields**: optional vision-based detection of signatures, initials, dates, text and checkboxes, with on-page review, editable placement and recipient assignment. Requires an operator-configured AI service; see [configuration and limits](docs/ai-field-suggestions.md). Analysis sends page images/text to that service only when requested.
- **PDF upload pipeline**: size + MIME validated, multi-document envelopes, every page flattened by PDFium into the copy that is signed and sealed, in-browser preview with page navigation, anchor-tag autoplacement (embed `{{sig:1}}` / `{{date:2}}` markers in your PDF, click "Auto-detect" to populate fields; read from the uploaded file's text)
- **23 field types**: signature, initials, date, text, number, checkbox, radio, dropdown, name, email, job title, phone, address, company, formula (recursive-descent expression parser with 18 unit tests), attachment, approve, decline, note, line, stamp, drawing
- **Per-field properties** via JSON meta: read-only, char limit, regex pattern, min/max for numbers, options for select fields, formula expression, conditional show-if rule, recipient-uploaded attachment, sender-uploaded stamp image (one envelope's distinct stamp images hold at most 24 megapixels together, since 2026-11: DEPLOYMENT.md §6.6)
- **Multi-select contextual toolbar**: select multiple fields with shift-click, change required state / recipient / size in bulk
- **Per-field assignee chip**: tiny pill on each placed field opens a portalled menu to reassign without touching the right rail
- **Conditional logic**: any field can be hidden until a source field has a chosen value; the source picker adapts to the source type (CHECKBOX → checked/unchecked, DROPDOWN/RADIO → option select, everything else → exact match). A condition or formula may read a field of the same recipient, of a CC, or of a signer who signs earlier in a sequential envelope, and only a field that holds a value (not a signature, initials, attachment, drawing, note, line, stamp or decline); the server refuses anything else on save and send (`src/lib/fields/rules.ts`), as well as a chain of more than 100 references (a field reading a field that reads another, and so on), a formula the evaluator cannot read (an unclosed or empty `{}`, an unknown character, more than 2,000 characters as typed or 18,000 as stored with its references rewritten to field ids), and more than 100,000 characters of formulas on one envelope as stored

### Recipients & Routing
- **Sequential or parallel** routing (default sequential)
- **Six roles**: SIGNER, APPROVER, CC, VIEWER, WITNESS, IN_PERSON_SIGNER
- **Conditional routing**: skip a recipient unless an earlier field has the trigger value — recorded in the audit chain as `signing_status=SKIPPED`. It is decided once the field's owner has signed, and a field they left empty reads as empty (since 2026-11, also in envelopes already in flight: see DEPLOYMENT.md §6.6)
- **Reassign-by-recipient**: a recipient who was sent the envelope by mistake can forward it to the right person (audit-recorded, generates a fresh JWS-signed token for the new email)
- **Decline with reason**, **finish-later drafts** persisted client-side and resumed when they return

### Signing Ceremony
- **UETA / ESIGN-aware consent**: explicit disclosure, version-tagged in the audit chain
- **Multi-font typed signatures**: four cursive fonts (Caveat, Dancing Script, Great Vibes, Sacramento), live preview, font choice persisted on the Signature row
- **Drawn signatures**: pointer-event canvas with quadratic-curve smoothing and coalesced events for sub-frame stroke fidelity, trimmed PNG export
- **DRAWING field**: freeform mark capture for diagrams, freehand notation, anything beyond a signature
- **Saved defaults**: a recipient can save their drawn signature + initials and apply-to-all on subsequent envelopes
- **Comments thread**: back-channel between sender and recipient, scoped to the envelope

### Templates & Bulk
- **Reusable templates**: save any envelope's structure (documents + fields + recipient roles) as a template, instantiate with role → email mapping (up to 500 templates per organisation, deleted ones included, `ORG_MAX_TEMPLATES`; stamp images count against the organisation's 1 GiB stamp budget, `ORG_STAMP_IMAGE_MAX_BYTES`, on every copy)
- **PowerForms**: public template links that mint a fresh envelope per submission (anonymous senders, optional)
- **Bulk send**: upload a CSV against a chosen template, one envelope per row (up to 200 rows and 1 MB, columns other than `name` and `email` ignored; needs the sender or admin role; one job at a time per user, queued first come, first served when the server is busy, with one running job per organisation, cancellable, and never resumed on its own after a restart), allowlist gate still applies, status dashboard surfaces per-row errors

### Cryptographic Audit Chain
- **Every state-change** is an `AuditEvent` row — `envelope.sent`, `recipient.signed`, `email.failed`, `envelope.voided`, etc. — with `{prev_hash, event_data, actor, ip, user_agent, timestamp, signature}`
- **Org-scoped signing keys** (Ed25519 and ML-DSA-65), generated when an organisation first signs and first seals, persisted to a dedicated volume, file permissions locked, never logged, never API-exposed
- **Two signatures on every seal**: the manifest is signed with Ed25519 and with ML-DSA-65 (FIPS 204, post-quantum), and both must verify, so a sealed PDF stays provable if Ed25519 is broken, to anyone who has pinned the ML-DSA key
- **Chain signing**: each event's hash signed with `@noble/ed25519`, chain head recorded on the SealedDocument
- **Sealed PDF output**: signatures stamped, human-readable audit page appended (with full recipient + field history), signed JSON manifest embedded as a PDF attachment, document hash bound into the chain
- **Verify command**: `npm run verify -- --fingerprint <Ed25519 key fingerprint> --pq-fingerprint <ML-DSA key fingerprint> <sealed.pdf>` — exits non-zero on any tamper, and on any document whose signing key is not the one you pinned. Tested against PDF tamper, audit event tamper, chain truncation, signature forgery, re-signing with a different key

### Operator Surface
- **Mail abstraction**: two backends (`mailhog` for dev, `smtp_relay` for production)
- **Code-level recipient allowlist** with its own unit tests (10 tests covering case, whitespace, subdomain spoofing, local-part spoofing, edge-case input). Configured via `MAIL_ALLOWLIST` env var
- **Brand color customization**: hex picker drives email button color and the signing-page header accent
- **Email logo upload**: per-org logo (PNG / JPEG / WebP, ≤200KB) appears at the top of every notification email
- **Custom email footers**, **default field font** (sans / serif / mono — drives the standard pdf-lib font used on sealed PDFs)
- **Folders**: nested envelope organization; up to 500 per organisation (`FOLDER_MAX_PER_ORG`), the first 50 in the sidebar and every one searchable under Folders
- **Bulk dashboard actions**: void / delete-drafts on multiple envelopes from the list view
- **Webhooks**: HMAC-SHA256-signed POST to your URL on every audit event (`X-DocuRidge-Signature: sha256=<hex>`). On completion, `envelope.completed` and `envelope.sealed` are dispatched together once the sealed PDF is stored. If storing it fails, `envelope.completed` goes out alone (with `envelope.seal_failed`) and `envelope.sealed` follows when the sender retries sealing, so fetch the sealed PDF on `envelope.sealed`, not on `envelope.completed`. **Webhooks are best effort**: an event is not retried after an answer or a failure, events are dropped when deliveries back up or the app restarts, and a receiver that fails 5 times in a row is suspended for a minute, doubling up to an hour. Do not treat them as a complete record: poll the API (or read the envelope's audit trail) for anything you must not miss. An organisation has up to 10 webhooks (`WEBHOOK_MAX_SUBSCRIPTIONS_PER_ORG`). Answer within 1 second of the connection opening to stay in the fast lane; a request still open then may be cut off and sent again through a small shared pool, with the same `X-DocuRidge-Delivery` id (so be idempotent), and a receiver that keeps taking longer, up to the 5-second limit, is delivered through that pool and can fall behind. Pausing or deleting a webhook also stops the deliveries still queued for it. What was not delivered, and why, is shown per webhook under Admin → Webhooks
- **Forward-completed**: send a signed PDF view-link to additional recipients after completion, with a per-link expiration (20 forwards a day and 100 in all per document). The mail names the member who forwarded it. The envelope page lists the links (who forwarded each, to whom, expiry, last use, state) to those who may revoke them (the member who forwarded it, the envelope's sender or an org admin); revoking one turns it off at once and is recorded in the audit trail
- **"Clear all" notifications**: per-user `notificationsClearedAt` cursor — the audit chain stays untouched, the bell just hides events older than the cursor

### Auth & Authorisation
- **Email + password**: Argon2id, email verification, password reset, account lockout after N failed attempts
- **Server-side sessions** via httpOnly cookies, CSRF protection on every server action
- **Org-scoped multi-tenancy** with `ADMIN` / `SENDER` / `VIEWER` roles
- **Centralized `can(user, action, resource)`**: the only authorization surface in the app — every endpoint, every action, every resource passes through it
- **Strategy-swap auth**: SSO (SAML / OIDC / CAS / Shibboleth) is plug-in work, not a rewrite — the auth layer is designed for the swap
- **Rate limiting** on `/login`, `/register`, `/password-reset`, signing-token endpoints and document downloads (which are also streamed, with a process-wide limit on reads in flight) — in-process token bucket, documented upgrade path to Redis

### Accessibility & Polish
- **WCAG 2.1 AA verified**, axe-core run in Playwright
- **Keyboard navigation** works for every flow including the signing ceremony
- **Mobile signing** tested at 390px (iPhone SE width)
- **ESC closes** every modal; focus management correct on route changes
- **Loading / error / empty states** explicit for every primary view

---

## See It In Action

**Full walkthrough on YouTube** — the entire flow: builder, multi-recipient routing, signing ceremony, sealed PDF, audit verification.

<p align="center">
  <a href="https://youtu.be/j0gYGRn2nuU">
    <img src="https://img.youtube.com/vi/j0gYGRn2nuU/maxresdefault.jpg" alt="DocuRidge — full walkthrough (YouTube)" width="720" />
  </a>
  <br/>
  <sub><a href="https://youtu.be/j0gYGRn2nuU">▶ Watch on YouTube</a></sub>
</p>

Or just glance at the signing ceremony in motion:

<p align="center">
  <img src="docs/media/signature-flow.gif" alt="DocuRidge signing ceremony — recipient adopts a typed signature, places it on the document, and confirms" width="900" />
</p>

> Higher-quality mp4 of the same clip is attached to the <a href="https://github.com/umzcio/DocuRidge/releases/tag/v1.0.0">v1.0.0 release</a>.

Each placed field carries the recipient's color so the document tells you at a glance who needs to sign what. The contextual toolbar appears on multi-select for bulk required-toggle, reassign, or delete:

<p align="center">
  <img src="docs/media/field-placement-detail.png" alt="Two recipients' fields placed on the same authorization-and-acceptance page — color-coded blue and copper — with the multi-select toolbar floating above the selection" width="900" />
</p>

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| **Frontend** | Next.js 15 App Router · TypeScript strict · Tailwind · Server Components + Server Actions |
| **PDF** | pdf-lib (stamping + sealing) · pdfjs-dist (in-browser preview + anchor-tag scanning) |
| **Database** | PostgreSQL 16 · Prisma (versioned migrations, no `db push`) |
| **Auth** | Argon2id (password hashing) · jose (JWS signing tokens) · server-side sessions |
| **Crypto** | @noble/ed25519 (audit chain and seals) · @noble/post-quantum ML-DSA-65 (seals) · org-scoped keys |
| **Mail** | nodemailer · two transports (MailHog / SMTP relay) · code-level allowlist gate |
| **Logging** | Pino (JSON) · per-request ID · user / action / resource fields |
| **Validation** | Zod everywhere — every request parsed and validated before it touches business logic |
| **Tests** | Vitest (unit + integration) · Playwright (e2e + a11y + smoke) |
| **Deployment** | Docker Compose · stack-isolated to `docuridge_*` containers / networks / volumes |

---

## Architecture

```
                        +------------------+
                        |    Browser       |
                        |  Next.js 15 RSC  |
                        +--------+---------+
                                 |  HTTPS at /DocuRidge
                        +--------+---------+
                        |  Reverse Proxy   |
                        |  (your nginx /   |
                        |   Caddy / etc.)  |
                        +--------+---------+
                                 |
                  +--------------+--------------+
                  |                             |
         +--------+---------+         +--------+---------+
         | docuridge_app    |         | docuridge_       |
         | Next.js + Prisma |         |   mailhog        |
         +--------+---------+         +--------+---------+
                  |                             |
         +--------+---------+         +--------+---------+
         | docuridge_       |         | external SMTP    |
         |   postgres       |         |   relay          |
         | (FS-encrypted)   |         |                  |
         +-------------------+        +------------------+
                  |
         +--------+---------+
         | docuridge_data   |
         |   /uploads       |
         |   /sealed        |
         |   /attachments   |
         |   /keys          |
         +-------------------+
```

The reverse proxy is yours — DocuRidge ships an example nginx snippet and connects via a docker network so the app container is never exposed on a host port.

---

## Quick Start

**Prerequisites:**
- Docker & Docker Compose
- A reverse proxy (nginx, Caddy, Traefik) — or use the local-dev override that binds to `127.0.0.1:3737`

**Setup:**

```bash
# Clone
git clone https://github.com/umzcio/DocuRidge.git
cd DocuRidge

# Configure environment
cp .env.example .env
# Edit .env — POSTGRES_PASSWORD, PUBLIC_URL, MAIL_BACKEND, BOOTSTRAP_*
# POSTGRES_PASSWORD is required: set it to the output of `openssl rand -hex 32`
# (the stack refuses to start without one, or with the old template's value).
# Compose builds DATABASE_URL from it; Postgres gets no host port
# (DEPLOYMENT.md §11).
# The four secrets (SESSION_SECRET, JWS_SIGNING_TOKEN_SECRET,
# JWS_RESET_TOKEN_SECRET, BOOTSTRAP_TOKEN) may stay empty: nothing after "=",
# and no comment on the line. Or set each to the output of
# `openssl rand -base64 32` (or `-hex 32`). Nothing else: only values in a
# form those generators write are accepted. Words, passphrases, and anything
# with spaces or punctuation are refused, and Compose cuts a value at a `$`.

# Launch the stack (all containers/networks/volumes scoped to "docuridge")
docker compose -p docuridge up --build -d

# Watch the entrypoint until it reports "Ready"
docker compose -p docuridge logs -f app

# Confirm what the container is really running with (prints no secret).
# Every secret must say "ok", with no WARNING, before you expose the instance.
docker compose -p docuridge exec app node boot-secrets.cjs --check

# Read the bootstrap token. If you set BOOTSTRAP_TOKEN in .env, it is that
# value. If you left it empty, the container generated one on the data volume:
docker compose -p docuridge exec app cat /data/secrets/BOOTSTRAP_TOKEN

# Visit /DocuRidge/setup with the token, choose an admin password, sign in.
```

**Where the secrets come from.** A secret set in `.env` is used as given. One
left empty is generated by the container on first boot and kept in
`/data/secrets` on the `docuridge_data` volume (one file per secret, mode
`600`); it is never written back to `.env`. The app and every script run in
the container read it from there. The container refuses to start with a value
that is not in a form a random generator writes (hex, base64, base32, letters
and digits, a UUID), or that reads as typed: a comment or placeholder copied
from a template, words, a passphrase, a keyboard pattern. The log names the
secret, the reason and what to do. [SECURITY.md §3.9](SECURITY.md) has the
rule and its limits.

**Upgrading from a release before 2026-11-20?** The old `.env.example` put a
comment after each empty secret, and Docker Compose passed that comment to the
app as the secret. If your `.env` still has those lines, your instance has
been running with publicly known secrets, and the new release will not start
with them, nor with secrets someone typed. Check before you deploy:
[DEPLOYMENT.md §6](DEPLOYMENT.md) has the steps and says what each rotation
breaks; [SECURITY.md §3.9.2](SECURITY.md) says what the exposure was.

### Local development without a reverse proxy

```bash
docker compose -p docuridge -f docker-compose.yml -f docker-compose.local.yml up --build -d
# now reachable at http://127.0.0.1:3737/DocuRidge
```

The override file binds the app to **`127.0.0.1:3737`** (loopback only, never `0.0.0.0`) and is **not** auto-loaded — production deploys stay isolated to the docker network.

### Tests

```bash
npm install
npm run test          # Vitest unit + integration
npm run test:e2e      # Playwright (requires the stack to be running)
```

---

## Audit Chain & Seal Verification

The chain is the heart of DocuRidge. Every audit event is a row:

```ts
{
  envelopeId: string,
  seq: number,                 // monotonic per-envelope
  prevHash: string,            // sha256 of the previous event in this envelope
  type: 'envelope.sent' | 'recipient.signed' | ...,
  data: { ... },               // canonical-JSON of the event payload
  actor: string,
  ipAddress: string,
  userAgent: string,
  createdAt: Date,             // fixed by the app before hashing; part of the hashed body (events since 2026-11-21)
  eventHash: string,           // sha256 of (prevHash + canonical(data) + createdAt + ...)
  signature: string,           // ed25519 signature of eventHash with the org key
}
```

The sealed PDF carries:
1. **Stamped fields** — signature images, typed cursive (rendered to PNG client-side so pdf-lib doesn't need custom font embedding), checkmarks (drawn as vector strokes because pdf-lib's standard fonts can't encode U+2713), date / text / formula values
2. **Human-readable audit page** appended at the end with the full event timeline
3. **Signed JSON manifest** embedded as a PDF attachment containing every event, the chain head hash, and the manifest's own two signatures, Ed25519 and ML-DSA-65 (manifest `version: 4`). Because the manifest carries the whole chain, a chain's size is bounded: evidence is always recorded, repeats that add none (a reload, a second download of the same file within the hour) are thinned by actor and file, and room is kept so a signer can always finish (see [SECURITY.md](SECURITY.md) §3.6)
4. **Document hash** bound into the chain so the sealed PDF is non-substitutable: `envelope.sent` records each document's canonical copy, and the seal refuses to sign if an item no longer points at it
5. **What each signer submitted**, bound into the chain when they sign: `recipient.field_filled` carries a SHA-256 of the stored value, and `recipient.signed` digests of the signer's name and email, the signing time, and everything the seal will draw for them (values, drawings, the signature image and typed signature, where each field sits). The seal recomputes these from the database before the org key signs and refuses on any difference, so a row edited after signing cannot be sealed ([SECURITY.md](SECURITY.md) §3.6)

Verify any sealed PDF against the org's signing key:

```bash
# In the app image; `-` reads the PDF from standard input
docker compose -p docuridge exec -T app node verify.cjs --fingerprint <Ed25519 key fingerprint> --pq-fingerprint <ML-DSA key fingerprint> - < sealed.pdf
# From a checkout, pinning the public keys themselves (a file may hold several PEM blocks, of either algorithm, e.g. rotated keys)
npm run verify -- --key /path/to/org-signing-keys.pem /path/to/sealed.pdf
```

`verify.cjs` is one file that needs only Node 22: copy it out of the image (`docker cp <app-container>:/app/verify.cjs .`) or build it with `npm run build:verify` to give to relying parties.

**Pin both keys.** Seals carry an Ed25519 and an ML-DSA-65 signature, and `verify` requires both on every document that says it has both. It cannot know that a document *should* have had both: someone able to forge Ed25519 signatures could drop the ML-DSA one and present the file as sealed before the organisation used ML-DSA. So when you supply an ML-DSA key (`--pq-fingerprint`, `DOCURIDGE_VERIFY_PQ_FINGERPRINT`, or an ML-DSA block in a `--key` file), a document without a matching ML-DSA signature fails (`pq_signature_missing`, `untrusted_pq_key`). That includes genuine documents sealed before version 4 manifests: check those against the Ed25519 key alone, and the result says it rests on Ed25519 only. DocuRidge shows an ML-DSA fingerprint as `ml-dsa-65:<64 hex characters>`; keep the prefix when you publish it. Bare hex does not say which algorithm it is of, and an ML-DSA fingerprint given bare as `--fingerprint` checks nothing (`verify` notes a trusted fingerprint that matches no key of the document).

**The trust anchor must come from outside the PDF.** The manifest embeds the public key that signed it, but anyone can alter a sealed PDF, re-sign it with a key of their own, and embed that key instead; every signature check then passes. So `verify` only reports `VERIFY OK` when the signing key matches a fingerprint (`--fingerprint`, repeatable) or public key (`--key <file>`) you supplied, or the `DOCURIDGE_VERIFY_FINGERPRINT` (comma-separated) / `DOCURIDGE_VERIFY_PQ_FINGERPRINT` / `DOCURIDGE_VERIFY_KEY_FILE` environment variables (for each algorithm, a flag replaces the environment; naming one key by flag never drops the other's check). With no trust anchor it still runs every check but ends with `VERIFY UNTRUSTED — key taken from the document` and exits 4. A key that doesn't match fails with code `untrusted_key` (exit 1).

Where relying parties get the fingerprint: an org admin sees it on any completed envelope's detail page (the "Certificate version · ed25519" and, for documents sealed with one, "Post-quantum key · ml-dsa-65" lines) and on the completion certificate, and the operator can read it from the key volume, which is where the application itself takes it from: every key has a public key record `org_<orgId>_<fingerprint>.pub` in `KEYS_DIR` (`node signing-keys.cjs list` prints them by organisation and algorithm; the file holds the PEM for `--key`). Do not take it from the `org_signing_key` table: the table is ordinary application data, and the application refuses a row that disagrees with the key volume instead of showing it. Publish the fingerprint through a channel recipients already trust (your website, a signed email, a contract annex) — never take it from the sealed PDF itself.

**The key volume is the trust anchor inside the application too.** The dashboard's audit export verifies each event's signature against the key the event names, and only when the key volume vouches for that key (its private key file, or its public key record); a key row that exists only in the database verifies nothing, an event without a signature breaks the chain, and a chain that no key on the volume can check is reported as not verified, never as intact. To rotate the org key, set `"revokedAt"` on its `org_signing_key` row and restart the app: the next signature generates a new key in a file of its own. Keep the retired key's `.pub` record on the volume (its private key file may be destroyed): events and seals it signed keep verifying against it. Back the volume up with its `.pub` files; a key restored from a backup is trusted again once its `.pub` record is back in `KEYS_DIR`. An envelope whose chain spans a rotation verifies in the app; its sealed PDF carries one key, the one that sealed it, so seal before rotating where you can (see SECURITY.md §3.6).

Exit codes: `0` verified against a trusted key, `1` failed (the `code:` line names the check, e.g. `post_seal_revision`, `duplicate_object`, `xref_mismatch`, `xref_malformed`, `stream_framing`, `name_encoding`, `object_stream_layout`, `stream_filter`, `object_framing`, `object_generation`, `number_encoding`, `encrypted`, `unreferenced_payload`, `trailer_info`, `unexpected_attachment`, `manifest_ambiguous`, `manifest_encoding`, `sealed_content_page_tree`, `sealed_content_pages`, `sealed_content_digest`, `sealed_content_too_complex`, `untrusted_key`, `manifest_version`, `pq_signature_missing`, `untrusted_pq_key`, `pq_manifest_signature`, `anchor_algorithm`, `event_hash`, `recipient_binding`, `document_binding`, `envelope_binding`, `binding_version`), `2` usage error, `3` unexpected error, `4` untrusted (no trust anchor supplied), `5` incomplete: a legacy (v1) manifest with no page-content digest, so the document body is not covered (exit `0` only with `--allow-legacy-manifest`).

The verifier:
- Checks the file is the single revision the sealer wrote, before reading anything else: any incremental update, `/Prev` link or bytes after the final `%%EOF` fails with `post_seal_revision`; an object number defined twice fails with `duplicate_object`; a cross-reference entry that resolves an object anywhere but where it is defined (or an object it does not list) fails with `xref_mismatch`; an unparseable file fails with `pdf_structure`. Viewers fetch objects through the cross-reference table while pdf-lib keeps the last definition in the file, so without this a file could show one thing and verify another. It also refuses the shapes pdf.js reads differently from pdf-lib, none of which the sealer writes: a stream not framed as `stream` CRLF/LF, a direct `/Length` of data, an optional EOL, `endstream`, whitespace, `endobj` (`stream_framing`); a cross-reference table whose subsection counts, 20-byte entries, object 0 or `/Size` are not what pdf-lib writes, an xref stream whose `/W`/`/Index` do not match its data, or a first object naming `/Linearized` anywhere, read from where pdf.js's lexer starts after the header by the upload check's own code (`xref_malformed`; pdf.js would rebuild the table from the raw bytes, where a hidden object can win, or take a linearized file's cross-reference data and page count from that dictionary instead of the final `startxref`); a name with a lower-case or needless `#xx` escape, or a dictionary spelling one key twice (`name_encoding`; pdf.js decodes `/R#6fot` as `/Root`, pdf-lib does not); an object stream whose offsets do not strictly increase, whose objects overrun the next offset, or that has anything but whitespace between or after its objects (`object_stream_layout`); an xref or object stream with any filter but a plain `/FlateDecode`, or with `/DecodeParms`, `/F`, `/DP`, `/FFilter` or `/FDecodeParms` (`stream_filter`; pdf.js applies a `/Predictor` and reads `/F`/`/DP` in place of `/Filter`/`/DecodeParms`, pdf-lib does neither); an object not closed by `endobj`, a comment inside an object or the trailer (pdf-lib skips it, so it can hide object syntax from the digest), anything but whitespace between objects, the xref section and `startxref`, a header line holding more than `%PDF-x.y` (pdf.js reads up to seven bytes as the version and lexes the rest of the line as objects, pdf-lib skips it as a comment), a comment before the first object holding `N G obj`, `endobj`, `xref`, `startxref` or `trailer`, or an object header not written `N G obj` or whose `obj` runs into the object after it (`object_framing`; pdf.js reads `obj0.95` as one word and the object as 0; pdf-lib skips such bytes, pdf.js fails to read the object before them and repairs); an object defined or referenced with a generation other than 0 (`object_generation`; pdf.js fetches an object stream only as generation 0); and a number not spelled exactly as pdf-lib writes its value, such as `7.0`, `+7`, `07` or `89.999999999999993`, one pdf.js reads as a different integer, or a reference whose object or generation number is not plain digits, or a number, or the `R` of a reference or `true`, `false` or `null`, run straight into the next byte (`number_encoding`; pdf.js reads `0.5-5000` as 0.55, pdf-lib as two numbers, and `[ 4 0 R9 0 R ]` holds two references to pdf-lib but none to pdf.js; pdf-lib reads numbers with `Number()`, so `7.00000000000000000000001 0 R` is object 7 to it and the digest, while pdf.js makes references only of integer tokens and drops the object; `/Rotate 89.999999999999993` is 90 to pdf-lib and 0 to pdf.js). Object headers, `startxref`, the classic table's subsection headers and object-stream offset pairs must be plain digits without leading zeros. A file with an `/Encrypt` entry in its trailer or cross-reference stream dictionary fails with `encrypted`, before any other check: the sealer never encrypts, and a viewer would decrypt the plain streams the digest covers into noise. As defence in depth, `N G obj`, `endobj`, `xref`, `startxref` or `trailer` (with any separator pdf.js's repair accepts, `\xA0` and `\x0B` included) anywhere outside the signed graph fails with `unreferenced_payload`: in an object the trailer's `/Root` does not reach (the trailer `/Info` and the manifest attachment, which the digest does not cover, count as outside), in the decoded data of a stream nothing references, or in an object or xref stream's dictionary. Such an object is a carrier whose hidden copies a viewer rebuilding the file from its raw bytes would take for the document. A trailer `/Info` that is not one dictionary of plain values fails with `trailer_info`. Unreferenced objects without such syntax, and that syntax inside the signed document itself, are accepted. This applies to seals of every version
- Re-extracts the JSON manifest from the PDF attachment, and requires the attachment to be stored exactly as the sealer stores it (`manifest_encoding` otherwise): an embedded-file stream with the keys pdf-lib's `attach()` writes and no others (one direct `/Filter /FlateDecode`; no `/DecodeParms`, `/DP`, `/F`, `/FFilter` or `/FDecodeParms`; `/Params /Size` equal to the file's length), holding one complete zlib stream and nothing after it, whose inflated bytes are byte for byte `JSON.stringify` of the manifest they parse to. So the file a PDF viewer saves from the attachment pane is the text that was checked: no filter a viewer applies and `verify` does not, no duplicate member name, no extra whitespace or other spelling of a value
- Reads the manifest version and refuses one it does not know, a version 4 manifest without its ML-DSA key or signature, and ML-DSA fields on an older one
- Checks that the manifest's signing keys match the trusted fingerprints/keys, and that their declared fingerprints match the embedded keys
- Verifies the manifest's own signatures against those keys
- Re-walks every event and recomputes `eventHash` from `prevHash + data` and the event's listed time. Events recorded before 2026-11-21 were hashed without their time and are checked by that rule, so files sealed earlier verify as before; for every later event, a manifest that lists another time than the signed one fails with `event_hash`
- Verifies each event's signature
- Compares the manifest's `recipients` and `documents` with the signed events: a recipient whose signing event commits to their name, email and signing time must be listed with exactly those (`recipient_binding`), and on an envelope sent since 2026-11-21 every recipient listed as signed or skipped must have such an event, the recipient list (who, and in which role, copy recipients included) must be the one the chain last recorded, the title must be the one sent (`envelope_binding`), and the documents must be the ones `envelope.sent` recorded (`document_binding`). A chain that signs or skips one recipient more than once (`recipient_binding`), or records `envelope.sent` more than once (`envelope_binding`), fails rather than being read as the later event replacing the earlier. Files sealed earlier carry no such commitments and verify as before
- Requires the manifest to be the only embedded file, for every version: the manifest is the single `/Names /EmbeddedFiles` entry named exactly `docuridge-manifest.json` (two such entries fail with `manifest_ambiguous`); any other entry, any catalog `/AF` item other than the manifest's file specification, or a manifest file specification carrying anything besides the manifest stream (e.g. a second stream under `/EF /UF`) fails with `unexpected_attachment`
- Walks the page tree strictly, for every digest version: each kid must be an indirect `/Type /Page` or `/Type /Pages` object whose `/Parent` is the node listing it, every `/Count` must match the pages below it, and nothing may be listed twice. Otherwise it fails with `sealed_content_page_tree`, because viewers and pdf-lib could disagree on which pages exist. For digest versions 1 and 2, which do not sign `/Pages` nodes, any key on one other than `/Type`, `/Kids`, `/Count` and `/Parent` also fails with `sealed_content_page_tree`: viewers inherit such keys onto pages (pdf.js paints a root `/Annots` on every page without its own), and the sealer never wrote any
- Recomputes the per-page sealed-content digest recorded in the signed manifest, using the digest version the manifest declares, and prints which version it checked (`sealed_content_pages` if the page count differs, `sealed_content_digest` if a page differs)
- Exits **non-zero** if anything fails

The sealed-content digest (`sealedContent.digestVersion` in the manifest; manifest `version: 3` and later) is a canonical hash of everything reachable from each page: inherited resources at any depth, every stream's dictionary and bytes, fonts, images, annotations and their appearance streams, `/MediaBox`/`/CropBox`/other boxes, `/Rotate`, plus catalog entries that change rendering such as `/OCProperties`. Version 3 also signs the page tree (every `/Pages` node, its `/Count` and inheritable attributes, and its `/Kids` in order) and each page's index, so adding, hiding, re-ordering or re-parenting a page fails `verify`, and signs every document-level embedded file (`/Names /EmbeddedFiles` entries and catalog `/AF` items) except the manifest attachment, which the seal adds after taking the digest. Version 4 (current, seals since 2026-11-21) also signs whether each value is written directly or through a reference: versions 2 and 3 resolved a reference before hashing what it names, so a holder of a sealed file could re-spell a direct value (an `/ImageMask`, the entries of a colour-key `/Mask`, a shading's `/Extend`, a function's `/N`) as a reference to a new object holding the same value, which PDFium (Chrome, Edge) reads differently from pdf.js, and the file still verified. Seals made with version 3 (2026-10-24 until version 4) still verify with their own algorithm and end with `VERIFY OK — DIGEST v3`, with a note that this is not signed. Seals made with version 2 (2026-10-23 until version 3) still verify with their own algorithm and end with `VERIFY OK — DIGEST v2`: every page is covered and the page tree and attachments are checked structurally as above, but neither is signed. PDFs sealed before that carry digest version 1 (no `digestVersion` field), which covered only page content streams and direct XObjects: `verify` still passes them but prints `VERIFY OK — LEGACY DIGEST (v1)` and warns that nested resources, annotations and page boxes are not covered. `--strict` requires version 4 and rejects versions 1, 2 and 3 (`sealed_content_legacy_digest`): a caller that runs `verify --strict` on envelopes sealed before 2026-11-21 must drop `--strict` for those, or re-seal them.

Manifests from the first releases (manifest `version: 1`) carry no `sealedContent` at all, so they bind the audit chain but not the document body: a v1 manifest copied from any genuine sealed PDF onto a forged body passes every other check, even against a pinned key. `verify` therefore ends such a result with `VERIFY INCOMPLETE — LEGACY MANIFEST (v1)` and exits 5. Pass `--allow-legacy-manifest` to accept it (`VERIFY OK — LEGACY MANIFEST (v1)`, exit 0) once you have established the body some other way, such as comparing the file's SHA-256 with a copy you already hold; `--strict` rejects it outright (`sealed_content_missing`).

Tested against: PDF byte-tampering, audit-event field-tampering, chain truncation, signature forgery, manifest substitution.

---

## Project Structure

```
DocuRidge/
├── docker-compose.yml
├── docker-compose.local.yml          # 127.0.0.1 binding for dev
├── .env.example
├── deploy/
│   └── nginx/docuridge.conf          # example reverse-proxy snippet
├── prisma/
│   ├── schema.prisma                 # full data model
│   └── migrations/                   # versioned migrations (no db push)
├── src/
│   ├── app/
│   │   ├── (auth)/                   # login, register, password reset
│   │   ├── dashboard/                # sender dashboard, envelopes, templates, settings
│   │   ├── sign/[token]/             # recipient signing ceremony
│   │   ├── form/[token]/             # PowerForms public route
│   │   ├── share/[token]/            # forward-completed view route
│   │   ├── setup/                    # one-time bootstrap
│   │   └── healthz, readyz/          # liveness + readiness probes
│   ├── components/                   # design-system primitives + dashboard chrome
│   ├── lib/
│   │   ├── audit/                    # event recording + chain signing
│   │   ├── auth/                     # session, passwords, can()
│   │   ├── crypto/                   # org-key generation + signing
│   │   ├── envelopes/                # lifecycle service (send / advance / void / complete)
│   │   ├── formula/                  # recursive-descent expression evaluator
│   │   ├── mail/                     # transport + allowlist
│   │   ├── pdf/                      # seal + anchor-tag scan + coords
│   │   └── webhooks/                 # HMAC-signed delivery
│   └── middleware.ts                 # request-ID, CSRF, trust-proxy
├── scripts/
│   ├── docker-entrypoint.sh          # bootstrap, migrate, start
│   └── verify.ts                     # the verify command
└── tests/
    ├── e2e/                          # Playwright
    └── unit/                         # Vitest
```

---

## Design Decisions

**Why bake basePath `/DocuRidge` in from day one?** Retrofitting it is brutal — every link, asset, fetch, redirect, and test breaks. Doing it from the first commit is essentially free, and it keeps subpath deployments first-class.

**Why store typed signatures as PNG instead of stamping cursive glyphs in pdf-lib?** Recipients pick from four cursive fonts (Caveat, Dancing Script, Great Vibes, Sacramento). Embedding all four as TrueType in pdf-lib would balloon the sealed PDF and require fontkit. Instead, the ceremony renders the chosen font to a high-res canvas, exports a trimmed PNG, and the seal pipeline embeds it like any other signature image. The sealed PDF stamps the actual cursive glyphs the recipient saw, with no custom font in the document.

**Why a code-level mail allowlist in addition to env config?** Defense in depth. The allowlist function (`isAllowedRecipient`) is called from the send pipeline whenever `MAIL_BACKEND=smtp_relay`. Refusal: log a structured warning, record an `EmailEvent` row, throw in non-production. A misconfigured env var alone cannot disable the safety net — removal is a code change documented in `SECURITY.md`.

**Why versioned Prisma migrations and not `prisma db push`?** Migrations are the schema change history. `db push` is a development convenience that makes the production migration runner unable to apply changes consistently. Every schema change here is a versioned migration that the entrypoint applies on startup.

**Why pdf-lib instead of a server-side headless browser?** pdf-lib operates on the actual PDF object graph — pages, fields, attachments, annotations. A headless browser would render to a new PDF and lose the ability to embed the signed JSON manifest as a proper PDF attachment that any standard PDF reader can extract.

**Why local Ed25519 instead of cloud KMS?** v1 is self-host-first. The org keys are generated on first use, persisted to a dedicated volume with `0600` permissions, and never logged. The cloud-KMS upgrade path is documented in `SECURITY.md` and is a strategy-swap, not a rewrite.

**Why a single canonical `can(user, action, resource)`?** Authorization logic scattered across endpoints is a pattern that ages badly. Centralizing it means every server action and route handler asks the same function the same question, and every authorization rule is unit-tested in one place.

---

## Roadmap

Out of scope for v1, on the path for future versions:

- **SSO**: SAML / OIDC / CAS / Shibboleth strategy implementations (auth layer is already designed for the swap)
- **KBA / ID verification**: third-party integration (Persona, ID.me, etc.) for high-assurance ceremonies
- **Cloud KMS / HSM**: key import flow + provider SDKs
- **Audit-chain externalisation**: write-only sink to a public ledger or shared archive for stronger non-repudiation
- **Notary / RON**: significant feature surface plus state-by-state legal review
- **Qualified Electronic Signatures (eIDAS QES)**: hardware crypto + qualified trust service provider
- **White-label theming**: full per-org theme override (DocuRidge currently customizes brand color + logo + email footer per-org)
- **Multi-language UI**: i18n catalog + locale switcher
- **Native mobile apps**: responsive web is the v1 target

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for ground rules, local dev setup, schema-change conventions, PR guidelines, and how to report security issues responsibly.

## License

[GPL-3.0](LICENSE) — open source, self-host freely. Redistribution requires that derivative works be released under the same license.

---

<p align="center">
  <em>"A document signed in haste is a document remembered at leisure."</em><br/>
  <sub>— DocuRidge, in the spirit of every CIO who has watched an unsigned PDF escape into the wild</sub>
</p>
