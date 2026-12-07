/**
 * Entry for the operator's storage tool. esbuild bundles this (and
 * src/lib/ops/storage-admin.ts, where the logic lives) into
 * dist/storage-admin.cjs; see DEPLOYMENT.md §12 for the commands.
 */
import { prisma } from '../src/lib/prisma';
import { main } from '../src/lib/ops/storage-admin';

main(process.argv.slice(2))
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async () => {
    // Fixed text: an exception's message may hold paths or SQL.
    process.stderr.write('storage-admin failed before it could report\n');
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
