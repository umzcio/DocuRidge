import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { COPY_CHECKS_REVISION } from './canonical-result';

/**
 * The version 6 draw-alike checks are tied to a revision
 * (COPY_CHECKS_REVISION, canonical-result.ts) that rows record when a copy
 * passes them: a row is taken as checked only at the current revision. So
 * the revision must move whenever the checks do, or a copy an earlier build
 * passed would skip rules it never met. This test pins what the checks are:
 * the source of copy-checks.ts and of every module it imports, at any depth
 * (comments and layout aside), and the versions of the packages they run
 * on. When it fails, the checks changed:
 *
 *   1. raise COPY_CHECKS_REVISION by one and say what changed in its list;
 *   2. append the digest this test prints to REVISION_DIGESTS below.
 *
 * Never edit an entry in place: each is what that revision's checks were.
 * Every version 6 row is then checked again, once, at its next send or seal
 * (canonical-source.ts, `copyChecksCurrent`).
 */
const REVISION_DIGESTS: readonly string[] = [
  // 1. The checks as of 2026-11-22.
  '0b8000ff856be17d70130243c0ab66c4436c56a9f2ca2e8d24381dbcbf1a5b80',
];

const ROOT = resolve(__dirname, '../../..');
const ENTRY = join(__dirname, 'copy-checks.ts');

/** A module's source as the checks run it: printed back from its syntax tree, without comments or the author's layout. */
function normalized(fileName: string, text: string): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(source);
}

/** The module specifiers a file imports or re-exports, statically or with `import()`. */
function specifiers(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = node.arguments;
      if (arg && ts.isStringLiteral(arg)) found.push(arg.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function resolveLocal(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && candidate.endsWith('.ts')) return candidate;
  }
  throw new Error(`cannot resolve ${specifier} from ${relative(ROOT, from)}`);
}

/** A bare specifier's package name (`pdfjs-dist/legacy/build/pdf.mjs` is `pdfjs-dist`), or null for a Node built-in. */
function packageName(specifier: string): string | null {
  if (specifier.startsWith('node:')) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/** Every module the checks run, and the packages they import, with a digest over both. */
function checksFingerprint(): { files: string[]; packages: string[]; digest: string } {
  const files = new Map<string, string>();
  const packages = new Set<string>();
  const queue = [ENTRY];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    const text = readFileSync(file, 'utf8');
    files.set(file, normalized(file, text));
    for (const specifier of specifiers(file, text)) {
      if (specifier.startsWith('.')) queue.push(resolveLocal(file, specifier));
      else {
        const name = packageName(specifier);
        if (name) packages.add(name);
      }
    }
  }
  const hash = createHash('sha256');
  const names = [...files.keys()].map((f) => relative(ROOT, f)).sort();
  for (const name of names) hash.update(`file ${name}\n${files.get(join(ROOT, name))}\n`);
  const versions = [...packages].sort().map((name) => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')) as { version: string };
    return `${name}@${manifest.version}`;
  });
  for (const version of versions) hash.update(`package ${version}\n`);
  return { files: names, packages: versions, digest: hash.digest('hex') };
}

describe('the version 6 copy checks are tied to COPY_CHECKS_REVISION', () => {
  const fingerprint = checksFingerprint();

  it('has one digest per revision, each different', () => {
    expect(REVISION_DIGESTS).toHaveLength(COPY_CHECKS_REVISION);
    expect(new Set(REVISION_DIGESTS).size).toBe(REVISION_DIGESTS.length);
  });

  it('the checks are what the current revision says they are', () => {
    expect(
      fingerprint.digest,
      `The version 6 copy checks changed (copy-checks.ts or a module it imports, or ${fingerprint.packages.join(', ')}). ` +
        `Raise COPY_CHECKS_REVISION in canonical-result.ts and append ${fingerprint.digest} to REVISION_DIGESTS in this file.`,
    ).toBe(REVISION_DIGESTS[COPY_CHECKS_REVISION - 1]);
  });

  it('reaches every module the checks run, and the packages they read PDFs with', () => {
    for (const name of [
      'copy-checks.ts', 'page-content.ts', 'content-lexer.ts', 'resource-check.ts', 'colour-check.ts', 'geometry-check.ts',
      'stream-data-check.ts', 'pdfjs-content-check.ts', 'pdfjs-font-check.ts', 'pdfjs-paint-check.ts', 'decode-limits.ts',
    ]) {
      expect(fingerprint.files).toContain(`src/lib/pdf/${name}`);
    }
    expect(fingerprint.packages.map((p) => p.replace(/@[^@]+$/, ''))).toEqual(expect.arrayContaining(['pdf-lib', 'pdfjs-dist']));
  });

  it('reads past comments and layout, and not past code', () => {
    const code = 'export function f(a: number): number {\n  return a + 1;\n}\n';
    const commented = '/** Adds one. */\nexport function f(a: number): number {\n  // the rule\n  return a   +   1; /* why */\n}\n';
    expect(normalized('x.ts', commented)).toBe(normalized('x.ts', code));
    expect(normalized('x.ts', code.replace('+ 1', '+ 2'))).not.toBe(normalized('x.ts', code));
    // A string or regular expression that looks like a comment is code.
    expect(normalized('x.ts', 'const r = /a\\/\\/b/;')).not.toBe(normalized('x.ts', 'const r = /a\\/\\/c/;'));
    expect(normalized('x.ts', "const s = '// x';")).not.toBe(normalized('x.ts', "const s = '// y';"));
  });
});
