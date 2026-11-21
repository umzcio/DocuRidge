#!/usr/bin/env bash
# DocuRidge container entrypoint.
#
# Responsibilities:
#   1. Refuse secrets that are not plausibly random; generate the ones left
#      blank and keep them on the data volume (SECRETS_DIR). Then refuse an
#      environment the app could not load.
#   2. Ensure /data subdirectories exist with correct permissions.
#   3. Run database migrations (prisma migrate deploy).
#   4. If the bootstrap state row is absent, create the org + admin (with
#      no password yet) and the BootstrapState row pointing at it. The
#      operator completes setup via the /setup page using BOOTSTRAP_TOKEN.
#      While setup is still pending, re-sync the stored token hash to the
#      current BOOTSTRAP_TOKEN on every boot so a rotated token revokes the
#      previous one (/setup itself also checks the live value).
#   5. exec the app process.
#
# This script must NOT log secrets to stdout. It never writes to ".env":
# that file stays on the host and reaches the container only as environment.

set -euo pipefail

log() {
  printf '[entrypoint] %s\n' "$1"
}

# ─── Step 1: secrets ─────────────────────────────────────────────────────
# boot-secrets.cjs refuses any of the four secrets that does not look like
# generator output (a comment or placeholder copied from an env template,
# words someone typed) and stops the boot here, before migrations, the
# bootstrap row or the app can use it. For each one left empty it generates a
# value and keeps it in SECRETS_DIR (default /data/secrets) on the data
# volume, so it is the same on the next boot. See SECURITY.md §3.9.
#
# With the secrets in place the same step loads every other setting once
# (src/lib/ops/boot-env.ts): a value the app's env schema refuses, such as a
# limit that is not a number or a seal ceiling below its default, stops the
# boot here too, instead of failing requests later.
#
# Nothing is exported from here. The app, the bootstrap step below and every
# script run later with `docker exec` read the secrets through the same
# reader (src/lib/secret-store.ts): environment first, then the stored file.
node /app/boot-secrets.cjs

# ─── Step 2: data dirs ───────────────────────────────────────────────────
mkdir -p "${UPLOADS_DIR:-/data/uploads}" "${SEALED_DIR:-/data/sealed}" "${KEYS_DIR:-/data/keys}"
chmod 700 "${KEYS_DIR:-/data/keys}"

# ─── Step 3: migrations ──────────────────────────────────────────────────
log "running prisma migrate deploy…"
node node_modules/prisma/build/index.js migrate deploy

# ─── Step 4: bootstrap admin ─────────────────────────────────────────────
log "checking bootstrap state…"
node /app/node_modules/.bin/prisma --version >/dev/null 2>&1 || true
node - <<'NODE_BOOTSTRAP'
const crypto = require('node:crypto');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
// The shared secret reader: the token is in the environment or in SECRETS_DIR.
const { requireSecret } = require('/app/boot-secrets.cjs');

(async () => {
  const prisma = new PrismaClient();
  try {
    const existing = await prisma.bootstrapState.findUnique({ where: { id: 1 } }).catch(() => null);
    if (existing) {
      if (!existing.completedAt) {
        const currentToken = requireSecret('BOOTSTRAP_TOKEN');
        const currentHash = crypto.createHash('sha256').update(currentToken, 'utf8').digest('hex');
        if (currentHash !== existing.tokenHash) {
          await prisma.bootstrapState.update({ where: { id: 1 }, data: { tokenHash: currentHash } });
          console.log('[entrypoint] setup pending; BOOTSTRAP_TOKEN changed, previous token revoked.');
        }
      }
      console.log('[entrypoint] bootstrap state exists; skipping creation.');
      return;
    }
    const adminEmail = (process.env.BOOTSTRAP_ADMIN_EMAIL || 'admin@example.com').toLowerCase();
    const adminName = process.env.BOOTSTRAP_ADMIN_NAME || 'DocuRidge Admin';
    const orgName = process.env.BOOTSTRAP_ORG_NAME || 'Acme Org';
    const orgSlug = process.env.BOOTSTRAP_ORG_SLUG || 'acme';
    const bootstrapToken = requireSecret('BOOTSTRAP_TOKEN');
    const tokenHash = crypto.createHash('sha256').update(bootstrapToken, 'utf8').digest('hex');

    await prisma.$transaction(async (tx) => {
      let org = await tx.organisation.findUnique({ where: { slug: orgSlug } });
      if (!org) {
        org = await tx.organisation.create({ data: { name: orgName, slug: orgSlug } });
      }
      let user = await tx.user.findUnique({ where: { email: adminEmail } });
      if (!user) {
        user = await tx.user.create({
          data: {
            email: adminEmail,
            name: adminName,
            mustResetPassword: true,
          },
        });
      }
      const membership = await tx.orgMember.findUnique({
        where: { orgId_userId: { orgId: org.id, userId: user.id } },
      });
      if (!membership) {
        await tx.orgMember.create({
          data: { orgId: org.id, userId: user.id, role: 'ADMIN' },
        });
      }
      await tx.bootstrapState.create({
        data: { id: 1, pendingAdminUserId: user.id, tokenHash },
      });
    });
    console.log('[entrypoint] bootstrap state initialised; visit /setup to complete.');
  } finally {
    await prisma.$disconnect();
  }
})().catch((err) => {
  console.error('[entrypoint] bootstrap failed:', err);
  process.exit(1);
});
NODE_BOOTSTRAP

# ─── Step 5: exec app ────────────────────────────────────────────────────
log "starting app: $*"
exec "$@"
