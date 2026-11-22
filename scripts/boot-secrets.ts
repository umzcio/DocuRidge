/**
 * Entry for the container's secret check. esbuild bundles this (and
 * src/lib/ops/boot-secrets.ts, where the logic and its tests live) into
 * dist/boot-secrets.cjs. The entrypoint runs it before anything else; an
 * operator runs it with --check (SECURITY.md §3.9, DEPLOYMENT.md §6).
 *
 * After the secrets, the same run loads the whole environment once, so a
 * setting the app would refuse stops the boot (src/lib/ops/boot-env.ts).
 *
 * Required instead of run, it only exposes `requireSecret`, the shared reader
 * the entrypoint's bootstrap step uses for BOOTSTRAP_TOKEN.
 */
import { main } from '../src/lib/ops/boot-secrets';
import { checkEnvironment } from '../src/lib/ops/boot-env';

export { requireSecret } from '../src/lib/secret-store';

if (require.main === module) {
  const argv = process.argv.slice(2);
  let code = main(argv);
  // The boot itself: with the secrets in place, load every other setting
  // once, so one the app would refuse stops the container here
  // (src/lib/ops/boot-env.ts). Not for the two checks. `--check` reports
  // the settings itself, as findings and without counting a secret the next
  // start will generate as missing; `--check-env-file` judges a file, not
  // this environment.
  const boot = !argv.includes('--check') && !argv.includes('--check-env-file');
  if (code === 0 && boot) code = checkEnvironment();
  process.exit(code);
}
