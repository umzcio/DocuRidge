/**
 * Entry for the container's secret check. esbuild bundles this (and
 * src/lib/ops/boot-secrets.ts, where the logic and its tests live) into
 * dist/boot-secrets.cjs. The entrypoint runs it before anything else; an
 * operator runs it with --check (SECURITY.md §3.9, DEPLOYMENT.md §6).
 *
 * Required instead of run, it only exposes `requireSecret`, the shared reader
 * the entrypoint's bootstrap step uses for BOOTSTRAP_TOKEN.
 */
import { main } from '../src/lib/ops/boot-secrets';

export { requireSecret } from '../src/lib/secret-store';

if (require.main === module) process.exit(main(process.argv.slice(2)));
