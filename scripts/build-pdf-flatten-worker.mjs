// Build the flatten worker bundle, dist/pdf-flatten-worker.cjs: the PDF
// worker child that draws with PDFium (src/lib/pdf-worker/flatten-child.ts).
//
// The vendored PDFium (vendor/pdfium) must be the pinned build: both files
// are hashed against src/lib/flatten/pdfium-pin.ts first, and the build
// stops on a mismatch. The WebAssembly is then embedded in the bundle, in
// place of src/lib/flatten/wasm-source.ts (which reads the file in dev and
// tests), so the sandboxed child reads nothing but its own bundle. The worker
// hashes the embedded bytes again before it instantiates them (pdfium.ts).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendor = path.join(root, 'vendor', 'pdfium');

const pin = readFileSync(path.join(root, 'src', 'lib', 'flatten', 'pdfium-pin.ts'), 'utf8');
function pinned(name) {
  const match = new RegExp(`export const ${name} = '([0-9a-f]{64})'`).exec(pin);
  if (!match) throw new Error(`pdfium-pin.ts has no ${name}`);
  return match[1];
}
function check(file, name) {
  const actual = createHash('sha256').update(readFileSync(path.join(vendor, file))).digest('hex');
  const expected = pinned(name);
  if (actual !== expected) {
    throw new Error(`vendor/pdfium/${file} is not the pinned build: sha256 ${actual}, pinned ${expected} (src/lib/flatten/pdfium-pin.ts)`);
  }
}
check('pdfium.wasm', 'PDFIUM_WASM_SHA256');
check('pdfium.cjs', 'PDFIUM_GLUE_SHA256');

const wasmSource = path.join(root, 'src', 'lib', 'flatten', 'wasm-source.ts');
const embedWasm = {
  name: 'embed-pdfium-wasm',
  setup(b) {
    b.onLoad({ filter: /[\\/]src[\\/]lib[\\/]flatten[\\/]wasm-source\.ts$/ }, (args) => {
      if (path.resolve(args.path) !== wasmSource) return undefined;
      return {
        contents:
          "import wasm from '../../../vendor/pdfium/pdfium.wasm';\n" +
          'export function pdfiumWasmBytes(): Uint8Array { return wasm; }\n',
        loader: 'ts',
        resolveDir: path.dirname(wasmSource),
      };
    });
  },
};

await build({
  entryPoints: [path.join(root, 'src', 'lib', 'pdf-worker', 'flatten-child.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: path.join(root, 'dist', 'pdf-flatten-worker.cjs'),
  loader: { '.wasm': 'binary' },
  plugins: [embedWasm],
  logLevel: 'warning',
});
