/**
 * Entry for the container's secret check. esbuild bundles this (and
 * src/lib/ops/boot-secrets.ts, where the logic and its tests live) into
 * dist/boot-secrets.cjs. The entrypoint runs it before anything else; an
 * operator runs it with --check in the running container (SECURITY.md §3.9.2).
 */
import { main } from '../src/lib/ops/boot-secrets';

process.exit(main(process.argv.slice(2)));
