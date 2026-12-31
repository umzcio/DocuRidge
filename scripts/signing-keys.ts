/**
 * Entry for the operator's signing key tool. esbuild bundles this (and
 * src/lib/ops/signing-keys.ts, where the logic lives) into
 * dist/signing-keys.cjs; see DEPLOYMENT.md §14 for the commands.
 */
import { prisma } from '../src/lib/prisma';
import { main } from '../src/lib/ops/signing-keys';

main(process.argv.slice(2))
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async () => {
    // Fixed text: an exception's message may hold paths or SQL.
    process.stderr.write('signing-keys failed before it could report\n');
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
