# DocuRidge — Security Model & Threat Model

This document describes the assets DocuRidge protects, the threats v1 mitigates, and the threats v1 explicitly defers to a production deployment phase. It is the source of truth for security decisions during the build.

---

## 1. Assets

| Asset | What | Why it matters |
|---|---|---|
| User credentials | Email + password hash (Argon2id) | Account takeover → impersonate sender, void or sign envelopes |
| Session tokens | Server-side session ID in httpOnly cookie | Hijack → full account access for session lifetime |
| Signing tokens | Per-recipient JWS, newest-token-wins, time-bounded | Forge → sign in someone else's name |
| Org signing key | Ed25519 private key for the audit chain | Forge → fabricate audit events, undermine non-repudiation |
| Document content | Uploaded PDFs, possibly contracts, employment docs, etc. | Confidentiality + integrity (must not be tampered post-sign) |
| Field values | What the signer typed/drew | Same — these are part of the legally-meaningful record |
| Audit chain | Hash-chained, signed log of every state change | Tampering breaks non-repudiation; this is the legal evidence |
| Sealed PDF | Final signed document with stamps + manifest | Distributed externally; integrity must be verifiable |
| PII | Names, emails, IPs, user agents in audit log | Subject to org data-handling policy and applicable regulations (GDPR / FERPA / HIPAA) |

---

## 2. Trust boundaries

```
[Internet]
    │ TLS terminated at nginx
    ▼
[nginx proxy]            ← TRUST BOUNDARY: anything past here is internal
    │ X-Forwarded-* headers
    ▼
[docuridge_app: Next.js]  ← TRUST BOUNDARY: framework input parsing (Zod)
    │ Prisma over private network
    ▼
[docuridge_postgres]
    │ SMTP via MailHog (dev) or external SMTP relay (production)
    ▼
[docuridge_mailhog | external SMTP relay]
```

Authenticated user sessions vs. unauthenticated signing-token sessions are *different* trust contexts. Signing tokens grant resource-scoped access (one envelope, one recipient, one window of time) — never general account access.

---

## 3. Threats v1 mitigates

### 3.1 Authentication threats

**Credential stuffing / brute force**
- Argon2id with appropriate memory/time/parallelism (`m=64MB, t=3, p=1` baseline; tuned per host)
- Account lockout after N failed login attempts within a window (default `5 / 15min`); lockout audited
- In-process token-bucket rate limit on `/login`, `/register`, `/password-reset`
- Generic error messages on failed login (no account-existence oracle)

**Session hijacking**
- httpOnly + Secure (via `X-Forwarded-Proto`) + SameSite=Lax cookies
- Path scoped to `/DocuRidge` so cookies don't leak to other apps on the same domain
- Server-side session store (DB-backed); sessions invalidatable on password change, lockout, or admin action
- Session ID is a CSPRNG random, indistinguishable from random tokens; not a JWT

**CSRF**
- SameSite=Lax cookies
- Origin/Referer check on all state-changing routes — validated against `PUBLIC_URL`'s origin, not the `Host` header
- Server Actions in Next.js include built-in CSRF protection; we *verify* the framework's defense is enabled rather than rolling our own
- Tested explicitly in Playwright with cross-origin POSTs

**Email-based account-takeover (verification, password reset)**
- Email verification token: signed JWS, time-bounded (24h), single-use, bound to user ID + email
- Password-reset token: same structure, shorter TTL (1h), single-use, invalidates all existing sessions on consumption
- Tokens stored hashed in DB so a DB read doesn't expose live tokens

### 3.2 Authorization threats (IDOR, privilege escalation)

- Centralized `can(user, action, resource)`; no inline role checks
- Every Server Action and route handler calls `can()` before mutating state or returning a resource
- Every resource lookup is org-scoped (`where: { id, orgId: user.orgId }`); Prisma queries never trust client-supplied org IDs
- Tests cover: cross-org access (denied), wrong-role access (denied), draft-envelope access by viewer (denied), signing tokens for wrong recipient (denied)
- **Owner-scoped actions:** a SENDER may void, correct or delete only envelopes they created, delete only their own templates, and publish, rotate or withdraw the public form only of a template they created; an ADMIN may do all of these on any resource in the org (`OWNER_SCOPED_FOR_SENDER`, `src/lib/authz/can.ts`). A check without the resource's creator fails closed. A public form creates and sends every envelope as the template's author, so each change to it is recorded on the template as `template.public_form_changed` (acting user, enabled, rotated) in the same transaction as the update.
- **SSO issuer binding:** SSO takes the IdP's email claim as proof of mailbox ownership, and open registration makes every new user an admin of their own org. A deployment-wide list of trusted issuers would let any of them save a trusted IdP with their own client registration and capture its users: new staff provisioned into their org, unverified registrations reclaimed into it. So `SSO_TRUSTED_ISSUERS` holds operator-set bindings, comma-separated `<org-slug>=<issuer-url>` entries (exact match, one per slug). A malformed entry stops the app from starting (`src/lib/env.ts`), and the parser drops it anyway (`src/lib/auth/sso-bindings.ts`). Only the bound org may save the issuer in admin SSO settings. The binding is checked again at use time: the login page and `/api/auth/sso/login` only offer bound, enabled orgs and pick one by `org=<slug>`, never by creation order; the state cookie carries the org's slug and issuer and the callback requires both to match a current binding; `resolveSsoUser` re-reads the org and refuses to provision into an unbound one.

### 3.3 Injection (SQLi, XSS, SSRF, command injection)

- **SQLi:** Prisma parameterizes everything; no raw SQL except in the verify command (which uses parameterized queries on read-only audit data)
- **XSS:** React escapes by default; no `dangerouslySetInnerHTML` in committed code; PDF text rendered as text, never injected as HTML; email templates plain-text + minimal HTML with escaped substitutions
- **SSRF:** Outbound HTTP to a URL a user or org admin configured goes through `src/lib/net/outbound.ts` (`guardedFetch`). Today that means webhook receivers and the per-org SSO issuer, plus the token and userinfo endpoints the issuer's metadata names. Open registration makes every new user an admin of their own org, so treat these URLs as attacker-chosen. The guard:
  - refuses names that only resolve inside a network: single-label names, a trailing dot (`svc.`), underscores (every compose container and network name), and `.local`, `.internal`, `.lan` and `.home.arpa`;
  - resolves the host and refuses if **any** A/AAAA answer is loopback, RFC 1918, CGNAT `100.64/10`, link-local/metadata `169.254/16`, unspecified, multicast or reserved, or an IPv6 ULA (`fc00::/7`), link-local (`fe80::/10`), or anything outside `2000::/3`;
  - parses IPv6 to 128 bits, so IPv4-mapped (`::ffff:7f00:1`), IPv4-compatible, NAT64 and 6to4 forms are judged by the IPv4 address they embed;
  - connects only to the vetted addresses through a pinned `lookup`, so DNS rebinding between the check and the connect cannot move the target, and it never follows redirects.

  Webhooks and the SSO issuer are vetted when they are saved and again on every request. `WEBHOOK_ALLOWED_INTERNAL_HOSTS` and `SSO_ALLOWED_INTERNAL_HOSTS` exempt named hosts on purpose; exempt hosts are still pinned. The AI provider (`DOCURIDGE_AI_BASE_URL`) and SMTP host are operator-set env values and are not guarded.
- **Command injection:** No shell-outs to untrusted input; the verify command takes an argv path validated to live within the sealed-PDF storage directory

### 3.4 Signing-token threats

- Signed JWS (`jose`), HS256 with a per-deploy secret OR Ed25519 with the org key (TBD in Phase 4 — for v1 stability we use a HS256 secret rotated independently from the org key; the chain-signing key stays specialized)
- Claims: `envelopeId`, `recipientId`, `iat`, `exp` (default 14 days, configurable), `jti`
- Newest-token-wins pinning: every mint site pins `jti` on the recipient row immediately, so the most recently issued token is the only valid one and every earlier token for that recipient is refused. That is what makes a reassigned recipient's old invite, or a link superseded by a reminder, stop working. The pinned token itself is NOT consumed by use — it stays valid across repeated requests (the signing ceremony needs many) until the recipient signs, declines, is skipped, or the token expires
- Bound to recipient: token holders can ONLY interact with the envelope and recipient pair encoded; cannot read other recipients' fields
- Access codes (optional second factor) are enforced server-side: every page, route and action that consumes a signing token resolves it through `loadGatedSigningSession` (`src/lib/signing/session-gate.ts`), which for a code-protected recipient also requires an unlock-proof cookie: an HS256 JWS under a key derived from the signing-token secret, bound to envelope, recipient, the current token `jti` and the code, expiring after 2 hours. A re-mint or reassign voids it. Until it is presented the page renders only the code form, with no envelope data
- Access-code guessing is bounded per recipient, independent of source IP (`src/lib/access-code-lockout.ts`): each attempt is reserved on the recipient row with one conditional `UPDATE … RETURNING` before the constant-time compare. After `ACCESS_CODE_MAX_ATTEMPTS` (5) wrong codes every attempt, correct or not, is refused for `ACCESS_CODE_LOCK_MINUTES` (15), doubling per lockout up to `ACCESS_CODE_LOCK_MAX_MINUTES` (1440). Failures do not age out. Each lockout is recorded as `recipient.access_code_locked` (activity feed, notification bell, webhooks). With the defaults a 14-day link allows about 100 guesses, which is negligible against the default 6-character code (36^6) but about 1% against a 4-digit numeric PIN, which the builder still accepts
- Rate-limited per-token: hammering a stolen token to brute-force fields is throttled
- Document state-aware: tokens for completed/voided/expired envelopes refuse signing
- Tested negatively: tampered signature, expired exp, replayed jti, wrong recipient, wrong envelope
- **Residual risk**: the emailed link is a bearer credential for its whole TTL (default 14 days, `src/lib/signing/token.ts` `ttlSeconds`) — a forwarded or leaked email grants signing ability until the recipient acts or the token expires. Mitigations in place: JWS signature, envelope + recipient binding, `exp`, `currentTokenExpiresAt`, sequential turn checks, and status gating (`signingStatus` / envelope status) — none of them shorten the window a leaked link stays usable within that TTL

### 3.5 File-upload threats

- MIME sniff (magic bytes), not just `Content-Type` header
- Hard size limit enforced before disk write (configurable, default 25 MB)
- Hard ceilings on decoded stream size (`PDF_MAX_DECODED_STREAM_BYTES`, default 64 MiB per stream; `PDF_MAX_DECODED_TOTAL_BYTES`, default 256 MiB per parse or seal step), enforced inside pdf-lib's decoder (`src/lib/pdf/decode-limits.ts`). Uploads decode every page's `/Contents` under the same ceilings, so a nested-FlateDecode bomb in an `/ObjStm`, `/XRef` or page content stream is rejected at upload (`pdf_too_complex`); sealing and `npm run verify` re-apply them.
- Sealing embeds all pages of one source document in a single pdf-lib copy pass (`appendUprightPages`, `src/lib/pdf/upright-page.ts`), so an object shared by many pages (a background image, fonts, the page tree reached through an annotation's `/P`) is copied into the sealed output once, and a `/Resources` dictionary shared by several pages is written once by reference rather than inline per page. What that pass copies is capped per document (`src/lib/pdf/seal-limits.ts`): pages (`PDF_MAX_PAGES`, default 2,000), dictionary entries and array elements reachable from the pages (`PDF_MAX_SEAL_OBJECTS`, 1,000,000), and stream bytes reachable from them, shared streams once plus each page's content again per page (`PDF_MAX_SEAL_BYTES`, 128 MiB). Upload measures the flattened document with the same walk and refuses it as `pdf_too_complex`; sealing measures again before embedding.
- One seal copies every document of an envelope into one output, so the per-document costs are also capped in sum (`src/lib/pdf/seal-limits.ts`): documents per envelope (`PDF_MAX_ENVELOPE_ITEMS`, default 25), and pages (`PDF_MAX_ENVELOPE_PAGES`, 4,000), seal objects (`PDF_MAX_ENVELOPE_SEAL_OBJECTS`, 2,000,000) and seal stream bytes (`PDF_MAX_ENVELOPE_SEAL_BYTES`, 256 MiB) summed over its documents. They are checked when a document is added, when the envelope is sent, and at seal time. Send also re-measures every document against the per-document caps (`src/lib/pdf/envelope-seal-check.ts`), because documents reused from a template or public form, or stored before the caps existed, never passed the upload check; an envelope that would fail to seal is refused before anyone signs. The sealed PDF is written with a classic cross-reference table and no object streams, so re-reading it (the content digest at seal time, `npm run verify` later) decodes nothing at parse time and one decode budget never has to hold every document's objects.
- Sealing is built before completion is claimed (`buildSealedEnvelope`, no side effects) and stored after (`persistSealedEnvelope`, idempotent under the envelope row lock). A document that fails to seal leaves the envelope open with every signature committed and an `envelope.seal_failed` audit event; the sender or an admin can retry from the envelope page.
- Fillable forms are flattened once, when an upload is canonicalized in the PDF worker (`src/lib/pdf/canonicalize.ts`), and that work is capped (`src/lib/pdf/seal-limits.ts`): field dictionaries (`PDF_MAX_FORM_FIELDS`, default 2,000), widgets (`PDF_MAX_FORM_WIDGETS`, 2,000), `/Kids` nesting and `/Parent` chain length (`PDF_MAX_FORM_DEPTH`, 32), and `/Annots` entries summed over pages (`PDF_MAX_ANNOTATIONS`, 20,000). A widget is drawn only through its own normal appearance, as pdf.js draws it; one without an appearance is dropped, since pdf.js draws nothing for it, so no appearance is generated and no field text is laid out. The field tree is walked once before pdf-lib's own traversal and must be a tree: a field reached twice (shared `/Kids`, loops) is refused. Widgets are matched to pages through one index, not a per-widget rescan, and an appearance shared by many widgets is drawn through one object (one copy, when it must be drawn from a copy); a canonical copy whose stream data would pass four times its upload (plus 1 MiB), not counting the pages' content forms, or whose content forms would pass the larger of that and 16 MiB (a stream many pages list among their `/Contents` is written into each page's form), is refused (`pdf_too_complex`). An over-cap form is refused at upload as `pdf_too_complex` (or `unsupported_form` when it cannot be flattened); sealing copies the canonical pages and does not flatten.
- pdf-lib reads an upload front to back and keeps the last definition of each object; pdf.js fetches each object where the cross-reference data says, rebuilding an index from the raw bytes only when that data is unusable. At upload (`src/lib/pdf/upload-xref.ts`) the cross-reference data is read as pdf.js reads it (the section `startxref` names, or the first-page one of a linearized file, then `/XRefStm` and `/Prev`, the first entry for a number winning; object and cross-reference streams included) and every object reachable from the catalog must resolve to the definition pdf-lib kept, with the same catalog; when pdf.js would rebuild its index instead, that index must name pdf-lib's definitions. An ordinary incremental update agrees; an object defined twice with the table naming the copy pdf-lib drops, an entry pointing into another stream's data, or a reachable object the table marks free is refused (`unreadable_pdf`). The reading follows pdf.js to the byte: a `startxref` before the header is followed, the first object is read from where pdf.js's lexer starts (after `%PDF-` and at most 7 version bytes), a rebuilt index files each object under the number pdf.js truncates it to (objects numbered from 2^31 up are refused), and an xref stream whose `/Index` is not an array is refused. Every stream's data must be the bytes pdf.js takes (after the line `stream` is on, `/Length` bytes, then `endstream`), which pdf-lib takes otherwise when `/Length` is indirect or wrong or more follows `stream` on its line; a stream nested in another object is refused. Object and cross-reference streams carry no `/F`, `/DP`, `/FFilter` or `/FDecodeParms` (pdf.js decodes by them, pdf-lib and qpdf do not), and object streams are unfiltered or a plain `/FlateDecode` with no `/DecodeParms`. An encrypted original, which qpdf decrypts, must give qpdf the entries pdf.js reads, though qpdf does not follow an `/XRefStm` stream's `/Prev`. An upload's names are read as pdf.js decodes them, and a number pdf.js reads as another value where it matters is refused, as is the `R` of a reference or `true`, `false` or `null` run into the next byte, which pdf.js reads as one unknown word (`src/lib/pdf/upload-syntax.ts`).
- The canonical copy runs each page's content as pdf.js runs the original, which the sender reviewed (`src/lib/pdf/page-content.ts`): a `/Contents` array is joined with nothing between its streams, `/Resources` are merged from the page tree category by category, an inherited page attribute (`/Resources`, `/MediaBox`, `/CropBox`, `/Rotate`, `/Annots`) stops at a `null` on the page or a `/Pages` node, as pdf.js reads it, and the content is a Form XObject of its own, so nothing it leaves open runs into the flattened widgets. pdf.js keeps one graphics-state stack across Form XObjects, so a `Q` without its own `q` would pop the copy's wrappers and, in the sealed file, the brackets around the stamps: every content stream of a canonical copy (page content, Form XObjects, Type3 glyphs, soft-mask `/G` streams, which pdf.js runs as forms whatever their `/Subtype`, and tiling-pattern cells, which pdf.js draws on a canvas of their own but runs operator by operator as it runs a page) is read as pdf.js reads it (`src/lib/pdf/content-lexer.ts`), and one that restores a state it did not save, or that pdf.js would stop reading, is refused at upload (`unreadable_pdf`) and again at seal time. Tokens must read alike too: PDFium takes a whole run of regular characters (neither whitespace nor a delimiter) as one token, an unknown keyword dropping the operands before it unless the run is exactly one operator or one number, while pdf.js splits a number or a known operator from what runs on after it (`0g` is `0` then `g`, `gq` is `g` then `q`, `200re` is `200` then `re`), so such a run counts as unreadable; so does a number pdf.js reads leniently: an exponent (`2e2`), a minus sign after the first character (`2-00`), a doubled sign (`--200`), or a sign followed by a newline. The search for an inline image's end reads the bytes after a candidate `EI` as pdf.js does, so it ends the image where pdf.js does. An inline image's dictionary (`BI` ... `ID`) counts as unreadable unless it reads alike: by the rules Image XObjects are held to, read through the inline abbreviations, and two of its own, no indirect reference anywhere in it (pdf.js follows one through the file, PDFium's inline parser cannot read one) and no `/SMask` (pdf.js applies one, PDFium ignores it). So: `/IM` (`/ImageMask`) a boolean; an image mask's `/D` (`/Decode`) exactly `[0 1]` or `[1 0]`; another image's `/D` two numbers per component of a colour space both viewers count alike, 0 and 1 at one bit per component, the default for `/Indexed`; `/Mask` an array of two integers per component, each pair within 0 to 2^bpc-1 with the first no greater, and none on an image mask; a `/CS` unless it is an image mask; no key both abbreviated and in full, nor any key twice. One known limit refuses more than needed: an inline image that names its colour space through the content stream's resources (`/CS /CS0`) and carries `/D` or `/Mask` is refused, because the content check reads no resources and so cannot count that space's components, although both viewers draw such an image alike. pdf.js also keeps the current path and text held for a text clip on its canvas, outside that stack, so a form that ends with an unpainted path joins it to the caller's next clip (an unpainted clockwise rectangle then cancels the clip and hides what is drawn under it, in pdf.js alone), and pdf.js 4.10 also handles a path still open at other operators otherwise than other viewers: a `Do` adds it to the form's `/BBox` clip, a Type3 glyph's own painting operator paints it, `ET` and a glyph's `d1` drop it, after `cm` pdf.js paints it where it was built while other viewers transform it by the new matrix, and a `gs` with a soft mask draws what follows on a scratch canvas without it; text shown in a clipping mode with no `ET` is clipped to at the caller's next `ET`. ISO 32000 (8.5.1) allows only path construction and `W`/`W*` between building a path and painting it, so the same streams are refused, at upload and at seal time, when any other operator pdf.js runs comes while a path is open, when they build a path inside a text object (`BT` ... `ET`, which ISO 32000 does not allow; pdf.js runs each such path operator in a save and restore of its own, dropping a clip marked on it), when they end with a path neither painted nor ended with `n`, or when they end inside a text object (after `BT`, or after text shown outside one, with no `ET`). They are refused as well where pdf.js clips otherwise than other viewers: a `W` or `W*` with no path open (pdf.js drops the clip at the next restore, PDFium keeps it for the next painted path); a `Do` inside a text object or after text shown outside one (ISO 32000 allows none there, and pdf.js hands the text held for a clip to the form, whose own `ET` applies it); an `ET` with no `BT` of the same stream. `d0` and `d1` are accepted only as the first operator of a Type3 glyph, since pdf.js runs `d1` as a clip in any stream where other viewers read it as glyph metrics. A glyph may not run `BT` or `ET`, nor may any Form XObject its font's `/Resources` reach, directly or through other forms' `/Resources` (pdf.js runs both inside the caller's text object, so their `ET` would apply the caller's text clip); a glyph whose font has no `/Resources` of its own may not run `Do`, since pdf.js then runs it against the resources of whatever content shows it. A glyph whose first operator is `d1`, which pdf.js alone clips to the box it declares, is refused unless every mark it makes has a conservative bound inside that box: path points with curve control points under the glyph's own `cm`s, a stroke padded by half its line width times the larger of the miter limit and √2 (both set by the glyph, since the caller's carry into it), an inline image's unit square; text, `Do`, `sh` and `gs` cannot be bounded and are refused there, as is any mark in a box of no area (pdf.js then clips nothing, Ghostscript everything). Glyphs are read from the `/CharProcs` of any dictionary, as pdf.js reads a Type0 font's from the Type0 dictionary itself, and a Type0 font with a Type3 descendant, which ISO 32000 does not allow, is refused. Each page's content form ends with an `n` of its own, so a page whose content merely ends in an open path is accepted and that path never reaches the flattened widgets or the stamps; the seal also writes an `n` before a page's first stamp. Annotations are read where pdf.js reads them, inherited from `/Pages` nodes included; a widget listed more than once is refused (`unsupported_form`); a widget appearance whose `/BBox` would clip it (zero area, a rotated `/Matrix`) or that lacks `/Subtype /Form` is drawn from a copy whose `/BBox` takes in every `/Rect` that draws it, and one without `/Resources` from a copy with an empty dictionary (pdf.js runs it against none).
- Signers review the canonical copy in pdf.js, while relying parties often open the sealed file in Chrome or Edge (PDFium). pdf.js runs with `ignoreErrors`, so it silently drops an XObject or `gs` it cannot prepare, and it models some resources otherwise than PDFium; either way the two would show different pages under one seal. So every canonical copy, at upload and again at seal time (copies of earlier versions included), may hold these resources only in shapes both draw alike (`src/lib/pdf/resource-check.ts`), anywhere in the file (page, form, pattern, Type3 and soft-mask resources alike): a tiling pattern only with `/PaintType 1`, or with `/PaintType 2` when its cell runs no operator that sets a colour or colour space (`g G rg RG k K cs CS sc SC scn SCN`), nor `Do`, `sh`, `gs`, an inline image or text shown (pdf.js runs an uncoloured cell's own colour operators, PDFium paints the cell as a stencil in the pattern's colour; a cell such as TikZ hatching, which only builds and paints paths, is a stencil to both); an XObject named in an `/XObject` dictionary only with `/Subtype` the name `/Form` or `/Image` (`/PS` and a string `(Form)` included); a form's `/Group` only as a dictionary, its `/I` and `/K` only as direct booleans; a shading's `/Extend` only as two direct booleans (PDFium reads a referenced or numeric value as false, pdf.js follows it and takes any truthy value); an XObject's `/OC` only as a dictionary; an ExtGState `/SMask` only as `/None` or a mask with `/S /Alpha` or `/Luminosity`, a `/G` that is a Form XObject with a `/Group` of `/S /Transparency` (pdf.js paints a group-less `/G` as content and drops a `gs` whose mask has no `/S`, PDFium masks), a group `/CS` of `/DeviceGray`, `/DeviceRGB` or `/DeviceCMYK` or none, a `/BC` of numbers, one per component of that space or all zero with no `/CS`, and a `/TR` of `/Identity` or none. An Image XObject may not carry an inline-image abbreviation as a key (`/IM`, `/D`, `/W`, `/H`, `/BPC`, `/CS`, `/F`, `/DP`, `/I`, `/L`: pdf.js reads them on XObjects too, ahead of the full names, PDFium never), its `/ImageMask` must be a direct boolean (PDFium reads a boolean without following a reference, as false; pdf.js follows it), an image that is not a mask (its `/SMask` included) must have a `/ColorSpace` unless its first filter is JPXDecode (pdf.js drops one without, PDFium paints it as a stencil), an image mask's `/Decode` must be `[0 1]` or `[1 0]` (pdf.js inverts when the first value is above 0, PDFium by its integer part), and another image's `/Decode` must hold two numbers per component of its colour space (pdf.js ignores a map of any other length, PDFium reads it), only 0 and 1 at one bit per component, and only the default for an `/Indexed` space. An image's `/Mask` must be an image-mask stream (`/ImageMask true`) or a colour-key array of exactly two direct integers per component, each range `min max` with 0 ≤ min ≤ max ≤ 2^bpc−1 (pdf.js masks everything for `[]` and nothing for a fraction, a reference or a short array, where PDFium does the opposite), and an image mask (`/ImageMask true`) may carry no `/Mask` or `/SMask` at all (pdf.js and poppler ignore either and paint the mark, PDFium and MuPDF apply it); a `/Mask` or `/SMask` stream is held to the image rules, and decoded as an image, whatever its `/Subtype`, as both viewers read it. pdf.js drops an image whose data fails to decode, where PDFium draws what it decoded, so every image whose filters pdf-lib decodes as pdf.js does (Flate, LZW, ASCIIHex, ASCII85, RunLength and chains of them; DCT, JPX, JBIG2 and CCITT images are left to the viewers) is decoded as far as pdf.js reads it, at upload and at seal time for a copy an older canonicalizer wrote, and refused when that fails, when a PNG predictor row it reads is tagged above 4, or when its `/Predictor` or predictor parameters are ones pdf.js refuses or reads otherwise; data that ends early but decodes is padded alike by both and accepted. Each image decodes under a budget of its own of up to 256 MiB (pdf-lib reserves what pdf.js reads up front, and a 600 dpi RGB Letter page is 101 MB, past the general 64 MiB per-stream cap), and the images of one document may decode 2 GiB in all, every stage of a filter chain counted (so a chain of cheap stages is charged for all the data it moves) (about 21 such pages, or 85 at 300 dpi) (`pdf_too_complex` past it), so a scan of many pages is accepted (40 pages of 300 dpi RGB Flate, about 1 GB decoded, take about 2 s) while a small file of many images that inflate without bound is refused in a few seconds. At seal time the copies an earlier canonicalizer wrote, whose images are decoded there, share one budget of 8 GiB across the envelope (about 15 s of the 60 s seal job), so a seal of many such copies is refused at once (a fixed structure message) rather than timing out on every retry. Anything else is refused (`unreadable_pdf`, and a seal-time failure for a stored copy). A canonical copy has no `/OCProperties`, so pdf.js shows all its optional content, while PDFium still judges each group with every group ON: a group whose `/Usage /View /ViewState` or `/Usage /Print /PrintState` is `/OFF`, or a membership dictionary hidden with every group on (`/P /AnyOff` or `/AllOff` over a group, an unknown `/P`, a `/VE` that is malformed or false, or names a stream, which PDFium reads as no group), is refused as `hidden_layers`, these values read as PDFium reads them (a string spelling `OFF` or `AllOff` counts as the name, and a stream's dictionary as a dictionary), whether or not the upload has `/OCProperties`, in what the pages reach as uploaded (XObject `/OC` included) and in the copy; then every Form and Image XObject loses its `/OC` in the copy, so every viewer draws it. Marked content (`/OC /name BDC`) keeps its properties and is judged the same way. Inline `/OC << ... >> BDC` dictionaries are refused only in a layered upload, as before: PDFium ignores them, and pdf.js shows them in the copy.
- Where pdf.js's tokenizer stops is modelled above; where its evaluator stops is found by running it. Every canonical copy is run through pdfjs-dist, the version the signing page uses, which builds every page's operator list in the PDF worker as the signing page reads it, with `ignoreErrors` (`src/lib/pdf/pdfjs-content-check.ts`). There an operator the evaluator throws on (`/Pattern cs /X scn` naming no pattern, `TJ` with a number for its array, `EI` without an inline image, an inline image mask whose data does not decode) drops the rest of its content stream, and any such error in a Type3 glyph's procedure drops the whole glyph, while poppler, Ghostscript and PDFium skip the operator and draw on. A copy for which pdf.js gives either warning (`getOperatorList - ignoring errors during ...`, `Type3 font resource ... is not available`) is refused at upload (`unreadable_pdf`) and, for a copy an older canonicalizer wrote, at seal time. Its other warnings (an unsupported shading type, a TrueType font it repairs, a missing resource it skips) leave the rest of the page drawn and are accepted. The same check reads the operator lists for the one thing pdf.js evaluates without a warning but its canvas cannot paint: an uncoloured (`/PaintType 2`) tiling pattern set as a colour with no colour of its own (`/Pattern cs /P0 scn`, no base colour space), in page content, forms, pattern cells or Type3 glyphs; the signing page would show its load error and PDFium draws nothing, so it is refused the same way. Image XObjects, whose decoding can drop only the image itself (pdf.js decodes each apart from the operator list; an image whose data fails to decode is refused at upload by its own check, below), are checked here through a one-pixel stub that keeps everything pdf.js reads before the decode; every other stream pdf.js may inflate is first decoded under the decode limits (`pdf_too_complex` past them), and the check runs within the worker's time limit and heap cap. The tests pin pdf.js's warning text, so an upgrade that rewords it fails CI.
- Filename sanitized; storage uses content-hash filenames, not user-supplied names
- Stored under `/data/uploads/<org_id>/<sha256>.pdf`; org-scoped path enforced
- Hash recorded at upload; verified before sealing
- Virus scan extension point (`scanFile(buffer)`) — no-op in v1, ClamAV documented
- Recipient attachments (ATTACHMENT fields): a declared-MIME allowlist and a size cap (`MAX_ATTACHMENT_BYTES`, default 10 MB, or the field's own), stored content-addressed under `/data/attachments/<org_id>/<sha256>.<ext>`. One recipient may upload to one field at most `ATTACHMENT_MAX_UPLOADS_PER_FIELD` times (default 10, the first upload and every replacement together, counted from the `recipient.attachment_uploaded` events); a reassignment or a sender's correction that replaces the recipient hands the row to another person, who starts a count of their own, so only uploads after the latest such event count. Past it the upload is refused with nothing written. A replacement's superseded file is deleted after the replacement commits, unless another attachment row in the org still references the same bytes; uploads and that cleanup lock the storage path (a Postgres advisory lock) so a concurrent upload of the same bytes can never lose its file. The audit chain keeps the replaced file's name, hash and size; its bytes are not kept.
- Signature, initials, DRAWING and STAMP images: PNG/JPEG magic bytes, a 2 MB encoded cap (`MAX_SIGNATURE_IMAGE_BYTES`), and a ceiling on the dimensions declared in the PNG IHDR / JPEG SOF header (`MAX_IMAGE_DIMENSION`, default 4096 px per side; `MAX_IMAGE_PIXELS`, default 8 MP). A PNG's image data must inflate to no more than its declared size, and animated PNGs are refused. The same check runs at submission and again in the sealer just before `embedPng`/`embedJpg`; an image that fails at seal time is skipped and logged, not decoded. Across an envelope, the images its seal embeds are capped in the declared pixels of the distinct ones (`SEAL_MAX_IMAGE_PIXELS`, default 64 MP) and in the stored size of every copy (`SEAL_MAX_IMAGE_BYTES`, default 32 MiB), checked at send and at every signing submission.

### 3.6 Audit-chain tampering

- Each event includes `prev_hash` (SHA-256 of prior event's canonical serialization)
- Each event signed with org Ed25519 private key (Phase 4)
- Chain is append-only at the data layer (no UPDATE or DELETE; enforced by Postgres permissions on the `audit_event` table — the app role has INSERT and SELECT only on that table)
- Verify command re-hashes and re-verifies the chain end-to-end, plus the document hash, plus the embedded JSON manifest
- Org private key never leaves its volume, never logged, never returned by any endpoint
- Tests cover: edit a value → verify fails, delete an event → verify fails, swap two events → verify fails, forge a signature → verify fails

### 3.7 PDF tampering (post-sealing)

- Document hash recorded in the audit chain at upload AND at seal
- Sealed PDF embeds a signed JSON manifest as a PDF attachment with the chain head signature
- Verify command re-computes content hash and verifies signatures against an org public key supplied out of band (`--fingerprint` / `--key`, or `DOCURIDGE_VERIFY_FINGERPRINT` / `DOCURIDGE_VERIFY_KEY_FILE`). It never trusts the key embedded in the PDF under test: the manifest's key must match the pinned one (`untrusted_key` otherwise), and with no trust anchor the result is `VERIFY UNTRUSTED — key taken from the document` with exit code 4, never `VERIFY OK`. A sealed PDF re-signed with a fresh Ed25519 key fails. Operators publish the org fingerprint (envelope detail page, completion certificate, `org_signing_key` table) through a channel relying parties already trust.
- Before reading anything through pdf-lib, `verify` checks the file is one revision with one definition per object (`src/lib/verify/pdf-structure.ts`). pdf-lib parses front to back and keeps the last definition of each object number, while viewers resolve objects through the final cross-reference table; an appended update (or a rebuilt xref over a body with a forged copy placed first) could make the viewer render a forged object while pdf-lib, and so the digest, saw the genuine one. An incremental update, `/Prev`/`/XRefStm` link or bytes after the final `%%EOF` fails with `post_seal_revision`; an object number defined twice (top level or in object streams) fails with `duplicate_object`; an xref entry that resolves an object anywhere but its definition, an object the xref does not list, or a `startxref`/`/Root` that disagrees with pdf-lib fails with `xref_mismatch`; a file pdf-lib can only parse by recovery fails with `pdf_structure`. The sealer (and a pdf-lib load/save) writes exactly one revision, so seals of every digest version pass. Agreeing on where each object is defined is not enough when the two parsers read the same bytes differently, so `verify` also refuses, for every version, the shapes pdf.js reads otherwise than pdf-lib (none of which pdf-lib writes): stream data not framed as `stream` CRLF/LF, a direct `/Length` of bytes, an optional EOL, `endstream`, whitespace, `endobj` (pdf.js starts the data after the first EOL and trusts `/Length`; pdf-lib starts right after `stream` and scans for `endstream`; pdf.js reads `endstreamendobj` as one word and scans the data for an `endstream` instead) fails with `stream_framing`; a classic table whose subsection counts or 20-byte entries are not exact, an object 0 other than `0 65535 f`, a `/Size` not above every listed object, an xref stream whose `/W`, `/Index` and data disagree or with an entry type above 2, or a first object carrying `/Linearized` fails with `xref_malformed` (pdf.js would reject the table and index every `N G obj` in the raw bytes, where a copy hidden in an unreferenced stream's data wins); a name spelled other than as pdf-lib writes it, such as a lower-case `#xx` escape that only pdf.js decodes (`/R#6fot` is `/Root` to a viewer), or a dictionary spelling one key twice, fails with `name_encoding`; an object stream whose header is not `/N` plain pairs, whose offsets do not strictly increase, whose objects overrun the next offset (pdf.js parses each slot only up to the next offset), or with anything but whitespace between or after its objects fails with `object_stream_layout`; an xref or object stream with any filter but a plain `/FlateDecode`, or with a `/DecodeParms`, `/F`, `/DP`, `/FFilter` or `/FDecodeParms` key (null included), fails with `stream_filter` (pdf.js applies a `/Predictor` and reads `/F` and `/DP` in place of `/Filter` and `/DecodeParms`; pdf-lib does neither, so the two read different entries or members, and pdf.js repairs); an object not closed by `endobj`, a comment inside an object (top-level or in an object stream) or the trailer, which pdf-lib skips and so could hide an `N G obj` from the digest that a raw-bytes repair would index, or any byte but whitespace between objects, the cross-reference table, the trailer and `startxref` (comments only before the first object), or an object header not written `N G obj` or whose `obj` runs straight into the object (pdf.js reads `obj0.95` as one word and takes the object as 0), fails with `object_framing` (pdf-lib skips such bytes, while pdf.js reads one token past `endobj` and fails the fetch: a stray `)` after the catalog sent it into repair, one after a Form XObject dropped it from the page); an object defined or referenced with a generation other than 0 fails with `object_generation` (pdf.js fetches an object stream only as generation 0, pdf-lib at any, so an object stream written `N 1 obj` hid its members from the viewer); and a number not spelled exactly as pdf-lib writes its value (`7.0`, `+7`, `07`, `.5`, `89.999999999999993`; pdf-lib's own rescaled spellings of values below 1e-6 or from 1e21 count as its own), a number pdf.js's digit-by-digit arithmetic reads as a different integer, or a reference whose object or generation number is not plain digits, or a number run straight into the next byte (pdf.js reads `0.5-5000` as 0.55, pdf-lib as two numbers), or the `R` of a reference or `true`, `false` or `null` run into the next byte (pdf.js reads `R9` as one unknown word, so `[ 4 0 R9 0 R ]` is two references to pdf-lib and the digest and none to a viewer, which drops those content streams or pages), fails with `number_encoding`, as do leading zeros in an object header, `startxref`, a classic subsection header or an object-stream offset pair (pdf-lib reads every number with `Number()`, so `7.00000000000000000000001 0 R` resolved object 7 for the digest while pdf.js, which makes references only of integer tokens, dropped that stream from the page; `/Rotate 89.999999999999993` was 90 to pdf-lib and 0 to pdf.js). A file with an `/Encrypt` entry (any value, direct or indirect) in its trailer or a cross-reference stream dictionary fails with `encrypted` before any other structural check: pdf-lib and the digest read the streams as stored (the verifier loads with `ignoreEncryption`), while a viewer would decrypt the sealer's plain streams into noise or ask for a password; the sealer never encrypts. Both checks also run on the canonical copies DocuRidge writes at upload and seal, which pdf-lib writes in exactly these spellings and never encrypts. Unreferenced objects are not refused as such: pdf-lib leaves some in genuine seals, and once the cross-reference data and every object are ones pdf.js reads exactly as pdf-lib does, no viewer falls back to them. As defence in depth, `verify` refuses with `unreferenced_payload` object or cross-reference syntax (`N G obj`, `endobj`, `xref`, `startxref`, `trailer`, with any separator pdf.js's repair accepts, `\xA0` and `\x0B` included) outside the signed graph: in any object the trailer's `/Root` does not reach (the trailer `/Info`, and the manifest attachment the seal adds after the digest, count as outside), in the decoded data of a stream nothing references, or in an object or xref stream's dictionary. Such bytes are a carrier whose hidden copies would win if a viewer ever rebuilt the file from its raw bytes. A trailer `/Info` that is not one dictionary of plain values (a reference or stream hung off it) fails with `trailer_info`, since `/Info` is not signed. The signed graph is not scanned, so a document about PDF syntax still verifies; the scan runs only when verifying a sealed PDF, not on the canonical copies DocuRidge writes at upload and seal. For digest versions 1 and 2, which do not sign the page tree, a `/Pages` node carrying any key besides `/Type`, `/Kids`, `/Count` and `/Parent` fails with `sealed_content_page_tree` (pdf.js inherits a root `/Annots` onto pages without their own). Tests: `src/lib/verify/pdf-structure.test.ts`, `src/lib/verify/sealed-pdf.test.ts`.
- The signed manifest's per-page digest (version 3, `src/lib/pdf/content-digest.ts`) covers every object reachable from the page: inherited and nested resources, stream dictionaries and bytes, annotations and appearance streams, all page boxes and `/Rotate`, and render-affecting catalog entries. It also signs the page tree (every `/Pages` node with its `/Count`, inheritable attributes and ordered `/Kids`) and each page's index, so a page added, hidden from `/Kids`, re-ordered or re-parented changes a signed value. Before digesting, every version walks the page tree strictly and fails with `sealed_content_page_tree` on a kid that is not an indirect `/Type /Page` or `/Type /Pages` object, a `/Count` that does not match the leaves below it, a `/Parent` that is not the listing node, or an object listed twice: pdf-lib (which the digest reads through) keeps only `/Type /Page` kids and ignores `/Count`, while pdf.js and PDFium trust `/Count` and treat kids without `/Kids` as pages, so such a tree could show pages the verifier never digested. Version 3 also signs the document-level embedded files (`/Names /EmbeddedFiles` entries and catalog `/AF` items) except the manifest attachment, which the seal adds after the digest. The manifest is identified by one rule (`src/lib/pdf/embedded-files.ts`): the single name-tree entry named exactly `docuridge-manifest.json`; two such entries are never treated as the manifest. Independently of the digest, `verify` requires for every version that the manifest is the only embedded file: a second entry with the manifest's name fails with `manifest_ambiguous`; any other entry, any `/AF` item besides the manifest's file specification, or a manifest file specification with extra keys, another `/F`/`/UF` name or a stream besides `/EF /F` (a file hidden "under" the manifest) fails with `unexpected_attachment`. Page-level `/AF` and file-attachment annotations are covered by the page digest (versions 2 and 3). Digest version 2 (2026-10-23 until version 3) signs each page's graph but not the tree or the attachment set; `verify` still accepts it, with both structural checks, labelled `DIGEST v2`. Digest version 1 (seals made before version 2) covered only `/Contents` and direct XObject payloads, so edits to nested images, fonts, annotations, `/CropBox` or a form `/Matrix` went undetected; `verify` still accepts version 1 for old seals but labels the result `LEGACY DIGEST (v1)`. `--strict` requires version 3 and rejects versions 1 and 2 (`sealed_content_legacy_digest`). A version 1 manifest (no `sealedContent`) binds no page content at all, so one lifted from any genuine old PDF onto a forged body would pass; `verify` reports it as `VERIFY INCOMPLETE — LEGACY MANIFEST (v1)` with exit code 5 even against a pinned key, exits 0 only with an explicit `--allow-legacy-manifest`, and `--strict` rejects it (`sealed_content_missing`). The verifier prints what the manifest says (title, ids, document names, hashes) before and whether or not any check passes, and its failure reasons quote declared values, so every string taken from the PDF is printed with terminal and bidi controls (C0, DEL, C1, U+061C, U+200E/F, U+2028/9, U+202A-202E, U+2066-2069) written as visible `\uXXXX` escapes (`src/lib/verify/printable.ts`): a forged manifest cannot clear the screen, print a fake `VERIFY OK` or hide the real verdict, and one missing or misshaping those fields still ends in `VERIFY FAILED`. Tests: `src/lib/verify/sealed-pdf.test.ts`, CLI exit codes in `src/lib/verify/trust.test.ts`.
- PAdES-style PDF signing attempted (Phase 4) for Adobe Reader's native trust UI; if shipped, tampering shows in Adobe directly. If deferred, the verify command is the canonical integrity check.

### 3.8 Email recipient safety (allowlist)

- `MAIL_BACKEND=smtp_relay` mode: every recipient email passes through `isAllowedRecipient()` at the send pipeline (not just at config time)
- Allowed addresses configured via `MAIL_ALLOWLIST` env var (comma-separated). Empty list → nothing sends, even with a valid backend configured.
- Refusal: log structured warning, do NOT send, throw in non-production
- Allowlist function has its own dedicated unit-test suite, independent of integration tests
- Removal procedure documented in `DEPLOYMENT.md`; involves an env flag AND removing the gate function in the same commit (no flag-only override)

### 3.9 Secrets management

- All secrets in env vars, loaded once at startup; never logged (Pino redaction list configured)
- Org Ed25519 private key generated on first boot, written to `/data/keys/org_signing_ed25519.key` with `0600` permissions
- Key file lives in a dedicated Docker volume; never on a host bind mount
- Bootstrap token (one-time) ditto: ephemeral, written to `.env`, used once, can be deleted after first admin password set
- `/setup` accepts only the `BOOTSTRAP_TOKEN` the app is running with now. It does not accept the token from first boot. While setup is pending, the entrypoint also re-syncs `bootstrap_state.tokenHash` to the current token on every boot. Rotating the value (`npm run bootstrap-token`, put it in `.env`, recreate the container) therefore revokes the old token at once. Once setup is complete the token no longer matters.
- If `BOOTSTRAP_TOKEN` is blank and the entrypoint cannot write `.env` (the default image: `/app` is root-owned), the generated token exists only inside the process. It changes on every boot and nobody can read it. Set `BOOTSTRAP_TOKEN` yourself in `.env` before you run `/setup`.
- No secret is ever returned by an API endpoint or rendered to a client view

#### 3.9.1 Secrets baked into images built before the `.dockerignore` fix

- **What happened**: the repository had no `.dockerignore`, so `COPY . .` in the
  build stage copied the build host's real `.env` into the build context.
  Next's `standalone` output then included that `.env`, and the runtime stage
  copied the whole standalone tree into the final image — so any image built
  before this fix carries a plaintext `/app/.env` holding the build host's live
  secrets.
- **Affected secrets**: `SESSION_SECRET`, `JWS_SIGNING_TOKEN_SECRET`,
  `JWS_RESET_TOKEN_SECRET`, `BOOTSTRAP_TOKEN`, `POSTGRES_PASSWORD`, and the
  credentials embedded in `DATABASE_URL`.
- **Whether this is a disclosure depends on where the image went.** The baked
  file grants no access that image access does not already imply, so the
  question to answer is who could read the image but not the build host:
  - **Rotate** if a pre-fix image was ever pushed to a registry, `docker save`d
    and moved, exported into a backup that is read by a wider audience, or built
    in CI (build logs and layer caches usually outlive the run and are often
    readable by more people than the server is). Rotate, rebuild, then delete or
    re-tag every affected image and purge the registry layer cache — deleting the
    image alone does not un-disclose what was already pulled.
  - **Rotation is optional** if the image only ever existed in the build host's
    local Docker daemon. Anyone who can read `/app/.env` out of it needs Docker
    access to that host, and can already read the `.env` on disk directly, so
    rotating buys nothing on its own. Confirm with
    `docker image ls` (no registry-namespaced tag) and by checking that no CI
    pipeline builds the image. Prioritize the filesystem permissions on the real
    `.env` instead — it should be mode `600`, not world-readable.
  - Either way, rebuild once this fix is in place so the image becomes safe to
    distribute later without having to remember this caveat.
- **Blast radius per rotation**, when rotation is warranted, so an operator can
  sequence it:
  - `JWS_SIGNING_TOKEN_SECRET` — invalidates every outstanding signing link;
    in-flight recipients need a fresh invite. Rotate in a quiet window.
  - `JWS_RESET_TOKEN_SECRET` — invalidates outstanding password-reset and
    email-verification links. Low impact.
  - `BOOTSTRAP_TOKEN` — only matters before `/setup` is completed. Rotating it and recreating the container revokes the old value even while setup is pending (§3.9).
  - `POSTGRES_PASSWORD` / `DATABASE_URL` — change in Postgres and in the
    environment together.
  - `SESSION_SECRET` — harmless to rotate; see below.
- **Not affected**: user sessions. `src/lib/auth/session.ts:27` mints session
  IDs with `randomBase64Url(32)` stored server-side; they are not signed with
  `SESSION_SECRET`. The org Ed25519 signing key is also unaffected — it lives
  on the `/data` volume (`Dockerfile:61-62`, `src/lib/crypto/org-key.ts:95-98`),
  never in the image.
- **Fix**: `.dockerignore` now excludes `.env` (and all `.env.*` variants) from
  the build context, and the runtime stage runs `rm -f /app/.env ...` as
  defense in depth. The logger no longer requires the full validated env
  (§3.10 unaffected — `LOG_LEVEL` and `NODE_ENV` are read directly), which is
  what let a populated `.env` be removed from the build context without
  breaking `next build`.

### 3.10 Logging hygiene

- Pino redaction list: `password`, `*.password`, `*.passwordHash`, `token`, `*.token`, `cookie`, `authorization`, `secret`, `signingKey`, `*.privateKey`, `bootstrapToken`
- Audit events log structured fields, never the raw resource (no PDF bytes, no full field values for sensitive types)
- IP and user-agent intentionally logged in audit events (legal record); password and token values are not

### 3.11 Rate limiting

- Token bucket per IP on auth endpoints, per token on signing endpoints, per user on bulk-send job creation
- Returns 429 with `Retry-After` header
- Counted in audit log when an endpoint is throttled, so attack patterns are visible

### 3.12 Headers / framework defaults

- `Content-Security-Policy`: strict; `script-src 'self'` only (Next App Router supports nonce-based inline if needed); `frame-ancestors 'none'`; `object-src 'none'`
- `Strict-Transport-Security`: set by nginx (terminates TLS); app does not need to emit it
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`
- Cookie flags as in §3.1

---

## 4. Threats v1 EXPLICITLY DEFERS

These are real threats. v1 does not address them. Production deployment must address them.

| Deferred threat | What it would take | Tracked in |
|---|---|---|
| SAML / CAS SSO, SSO-only mode | Auth strategy interface; SP metadata; `AUTH_STRATEGY=sso_only` | Per-org OIDC ships (bound via `SSO_TRUSTED_ISSUERS`, §3.2); see DEPLOYMENT.md §4 |
| KBA / ID verification | Third-party integration (e.g., Persona, ID.me) | Out of v1 scope |
| Notary / RON | Significant feature surface + state-by-state legal review | Out of v1 scope |
| Qualified Electronic Signatures (eIDAS QES) | Hardware crypto, qualified trust service provider | AES is the v1 ceiling |
| Cloud KMS / HSM integration | Provider SDK; key import flow | Local key file for v1, upgrade path documented |
| Audit-chain externalization (e.g., to a public ledger or shared archive) | Configurable sink; tamper-evident archival | Out of v1 scope; v1 chain is locally verifiable |
| Multi-tenancy beyond a single org | Org-switching UI, per-org branding, user-org join model | Schema is org-scoped but no UI |
| Real CA-issued PAdES certificate | Procurement; rotation; CRL/OCSP | Self-signed if PAdES ships at all in v1 |
| Backup / restore tooling | `pg_dump` + key + uploads volume rotation | Documented in OPERATIONS.md but not automated |
| Centralized observability (OpenTelemetry, Sentry, Loki) | Exporter config; instrumentation | Hooks documented; not wired |
| WAF / DDoS protection | Layer-7 in front of nginx | Infrastructure problem, not app |
| Subresource Integrity / dependency pinning policy | npm audit signing, supply chain controls | Documented as a gap |

---

## 5. Threats per OWASP Top 10 (2021 / 2025-aligned)

| Category | v1 mitigation |
|---|---|
| A01 Broken access control | Centralized `can()`; org-scoped queries; signing tokens scoped to (envelope, recipient) |
| A02 Cryptographic failures | Argon2id; Ed25519 audit signing; httpOnly Secure SameSite cookies; TLS at proxy; secrets only in env + locked-down volume |
| A03 Injection | Prisma parameterization; React escaping; validated argv in verify command |
| A04 Insecure design | Threat-model-first build; this document; review at each phase exit |
| A05 Security misconfiguration | Hardened CSP; Pino redaction; default ports configurable; strict TS |
| A06 Vulnerable / outdated components | Lockfile committed; deps pinned; `npm audit` in CI; documented review cadence |
| A07 ID and authn failures | Argon2id; lockout; rate-limited auth; generic error messages; verified email; bounded reset tokens |
| A08 Software and data integrity | Audit chain; signed sealed-PDF manifest; verify command; document hash recorded twice (upload, seal) |
| A09 Logging / monitoring | Structured Pino; per-request ID; user/action/resource fields; audit chain as legal evidence; `/healthz` `/readyz` |
| A10 SSRF | User/admin-configured URLs go through `guardedFetch`: resolve, refuse any non-public answer, pin the connection, no redirects (§3.3) |

---

## 6. Specific bug classes called out

- **CSRF on Server Actions**: framework defense verified, not assumed.
- **XSS via PDF text fields**: field values rendered as React text nodes only, never as `dangerouslySetInnerHTML`. PDF stamping uses pdf-lib's text APIs (no eval, no template injection).
- **Forged field values**: `fieldValues` is whatever the signer posts, so `completeRecipientSigning` (`src/lib/envelopes/lifecycle.ts`) settles the values the signing page fixes before visibility, required checks or storage see them. A read-only field stores the sender's default whatever is posted (a different value is refused; one with no default takes none). A CHECKBOX is `'true'` or unchecked, anything else is refused, and a required one must be `'true'`. A DATE field stores the server's date at signing, on the calendar of the time zone the page reports (UTC if missing, unknown or a UTC offset such as `+23:59`, which would let the signer pick yesterday, today or tomorrow at any instant), never the posted text; an optional one only when the signer filled it. The seal draws what was stored: an optional DATE left blank, or one its condition hid, is sealed blank (`src/lib/pdf/seal-render.ts`); only a required DATE with no condition that was stored empty, which a signing before this rule could do by posting it empty, is still sealed with the seal's UTC date, as it was then (such a DATE with a condition is now sealed blank). The zone is still the signer's to state, so the date can differ from the server's UTC date by about a day either way (real zones run from UTC-12 to UTC+14), as it would for a signer who really is in that zone. APPROVE and FORMULA values are rewritten by the server. Tests: `src/lib/envelopes/field-validation.test.ts`.
- **IDOR on signing tokens**: token's `recipientId` MUST match the request's resource lookup. Tested.
- **Session fixation**: session ID rotated on login.
- **Open redirect**: redirect targets validated against an allowlist of internal paths; no user-supplied absolute URLs.
- **Timing attacks on token comparison**: constant-time compare for bootstrap token, JWS signatures (handled by `jose`), and any string equality on auth values.
- **Mass assignment**: every Prisma create/update receives an explicit field whitelist; no `Object.assign(model, body)`.
- **Unbounded stored text**: free text that lands in permanent rows is bounded server-side on every path, not only in the form. A void reason is at most 1000 characters after trimming (`VOID_REASON_MAX`, `src/lib/envelopes/void-reason.ts`) for the single and the bulk void alike, and `voidEnvelope` refuses a longer one itself before writing anything, since `voidReason` and the `envelope.voided_by_sender` event are kept for good and the dashboard lists read them back on every render.
- **PDF parsing DoS**: pdf-lib inflates compressed streams synchronously with no limit of its own. DocuRidge caps the encoded upload size and the decoded size of every stream and of each document parse (see §3.5); a PDF that exceeds them is rejected with a validation error, not a hang. The seal-time work on a document (form flattening, and the objects, bytes and pages its single copy pass writes) is capped too, and checked at upload with the same caps, so an accepted file can be sealed within them. There is no wall-clock parse timeout: work up to the ceilings still runs on the request's event loop.

---

## 7. Production prerequisites (handed off to UM)

These must be in place before the app handles real signatures:

1. **SSO via CAS / Shibboleth** — auth strategy swap; gate the email-password path with `AUTH_STRATEGY=sso_only` or similar.
2. **Real TLS cert on nginx** — already terminated at proxy; ensure cert is current and CA-issued.
3. **Backup strategy** — `pg_dump` cron, key file replicated to a secondary location, uploads volume snapshot.
4. **Allowlist removal** — env flag flipped + gate function removed in the same commit; documented in DEPLOYMENT.md.
5. **Org signing key custody** — decide if the key stays on this host or moves to a KMS/HSM; document key-rotation procedure.
6. **Observability** — Sentry or equivalent for error tracking; Loki/CloudWatch for log aggregation; metrics endpoint for Prometheus.
7. **Rate-limiter promotion** — Redis-backed if more than one app instance.
8. **Pen test or formal security review** — third-party.
9. **Legal review** — UETA/ESIGN consent text, audit-trail format meets evidence standards, retention policy.

---

## 8. Verification

The build's security claims are verifiable:

- Authn / authz / token / mailer / audit code paths have unit tests covering both happy and adversarial inputs.
- Playwright end-to-end tests cover negative flows (cross-org access, expired tokens, etc.).
- `npm run verify -- --fingerprint <org key fingerprint> <sealed.pdf>` reproduces the cryptographic chain check against a pinned org key.
- Threat → mitigation → test mapping is grep-able: each test names the threat it covers in its description.

If a row in §3 cannot be tied to at least one test, that row is not yet shipped.
