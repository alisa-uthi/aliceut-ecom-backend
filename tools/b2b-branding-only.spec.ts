/**
 * BRD 12 #2 and FR-P-06d: the business account type is branding only. No pricing, cart, catalog, search, worker or relay source may
 * branch on it, so a B2C and a B2B buyer get identical prices and carts. Only identity (which stores it and puts it in the token) and
 * the claims contract in libs/shared may name it. A new reader outside those fails here and must be justified by amending the BRD first.
 *
 * The scanned apps are DERIVED (every directory under apps/ except identity and api), so a new domain app is covered the day it is created.
 * Comments are stripped with the TypeScript scanner, not a regex, so a `//` inside a string literal can never hide a real read.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';

const ROOT = join(__dirname, '..');
/** identity owns the flag; api is the composition root (it binds modules and names no business rule). */
const EXEMPT_APPS = new Set(['identity', 'api']);
/** libs/shared carries the JWT claim type and parser: the one documented exemption. Nothing else under libs/ may name it. */
const SHARED_EXEMPTION = 'libs/shared';
const PATTERN = /account_?type|\bB2B\b|isB2B/i;
const TEST_FILE = /\.(spec|testing)\.ts$|\.e2e-spec\.ts$/;

const appDirs = (): string[] =>
  readdirSync(join(ROOT, 'apps'))
    .filter((name) => !EXEMPT_APPS.has(name) && statSync(join(ROOT, 'apps', name)).isDirectory())
    .map((name) => `apps/${name}`);

const libDirs = (): string[] =>
  readdirSync(join(ROOT, 'libs'))
    .map((name) => `libs/${name}`)
    .filter((dir) => dir !== SHARED_EXEMPTION && statSync(join(ROOT, dir)).isDirectory());

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith('.ts') && !TEST_FILE.test(full) ? [full] : [];
  });
}

/** The source with every comment removed, found by the real scanner (string and template literals are left intact). */
export function stripComments(source: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ false, ts.LanguageVariant.Standard, source);
  let out = '';
  // true = this open brace belongs to a template `${`; the matching `}` must be re-scanned as the template's continuation.
  const braces: boolean[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) continue;
    if (kind === ts.SyntaxKind.TemplateHead) braces.push(true);
    else if (kind === ts.SyntaxKind.OpenBraceToken) braces.push(false);
    else if (kind === ts.SyntaxKind.CloseBraceToken) {
      if (braces.pop() === true) {
        const next = scanner.reScanTemplateToken(false);
        if (next === ts.SyntaxKind.TemplateMiddle) braces.push(true);
      }
    }
    out += scanner.getTokenText();
  }
  return out;
}

export const readsAccountType = (source: string): boolean => PATTERN.test(stripComments(source));

describe('B2B account type is branding only', () => {
  it('should scan every app except identity and api, derived from the directory listing', () => {
    const apps = appDirs();

    expect(apps).toEqual(expect.arrayContaining(['apps/pricing', 'apps/cart', 'apps/catalog', 'apps/search', 'apps/outbox-relay']));
    expect(apps).not.toContain('apps/identity');
    expect(apps).not.toContain('apps/api');
  });

  it('should exempt libs/shared and nothing else under libs/, and the exemption is real (the claim parser names it)', () => {
    expect(libDirs()).not.toContain(SHARED_EXEMPTION);
    expect(libDirs()).toEqual(expect.arrayContaining(['libs/platform', 'libs/integrations', 'libs/contracts']));
    const parser = join(ROOT, SHARED_EXEMPTION, 'src/guards/claims-parser.ts');
    expect(existsSync(parser)).toBe(true);
    expect(readsAccountType(readFileSync(parser, 'utf8'))).toBe(true);
  });

  it.each([...appDirs(), ...libDirs()])('should not be read by any non-test source under %s', (dir) => {
    const offenders = sourceFiles(join(ROOT, dir))
      .filter((file) => readsAccountType(readFileSync(file, 'utf8')))
      .map((file) => relative(ROOT, file));

    expect(offenders).toEqual([]);
  });

  describe('the detector itself', () => {
    it.each([
      ['a property read', 'const t = claims.account_type;'],
      ['a camelCase read', 'if (user.accountType === "B2B") discount();'],
      ['a string literal on the same line after a URL', "const u = 'http://x'; if (user.accountType) price();"],
      ['a URL then a real read after a line comment marker inside a string', "const u = '//not a comment'; const b = isB2B(user);"],
      ['a read after a block comment on the same line', '/* note */ const x = account_type;'],
      ['a template literal that holds the word after a URL', 'const s = `http://x ${user.accountType}`;'],
    ])('should detect %s', (_name, snippet) => {
      expect(readsAccountType(snippet)).toBe(true);
    });

    it.each([
      ['a line comment', '// B2B is branding only\nconst a = 1;'],
      ['a block comment', '/* account_type is not read here */ const a = 1;'],
      ['a JSDoc comment', '/**\n * No B2B_TIER, no accountType.\n */\nexport const a = 1;'],
    ])('should ignore %s', (_name, snippet) => {
      expect(readsAccountType(snippet)).toBe(false);
    });
  });
});
