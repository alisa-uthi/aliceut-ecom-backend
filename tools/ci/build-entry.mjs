#!/usr/bin/env node
// Bundles ONE entry point to dist/entries/<image>/main.js with esbuild.
// Usage: node tools/ci/build-entry.mjs --image=<image>   (or: --image <image>)
//
// - First-party code (apps/*, libs/*) is bundled; tsconfig.base.json `paths` are resolved by esbuild.
// - node_modules stay external (`packages: 'external'`): the image gets them from its prod-deps layer.
// - dist/entries/<image>/externals.json lists the npm packages the bundle requires (from esbuild's metafile); the
//   image smoke test checks each one exists in the image's node_modules.
// - esbuild does not emit `emitDecoratorMetadata`, and NestJS DI reads `design:paramtypes`. Every first-party
//   .ts file is therefore compiled per file with ts.transpileModule (the emit ts-node --transpile-only uses) and
//   esbuild only does resolution and bundling. isolatedModules is on so const-enum and re-export hazards are
//   reported. Type checking is `npm run typecheck` (tsc --noEmit), not this script.
import { builtinModules } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import ts from 'typescript';

import { listEntries } from './list-entries.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function imageArg() {
  const argv = process.argv.slice(2);
  const eq = argv.find((a) => a.startsWith('--image='));
  if (eq) return eq.slice('--image='.length);
  const i = argv.indexOf('--image');
  return i >= 0 ? argv[i + 1] : undefined;
}

export function readCompilerOptions(cfgPath = join(root, 'tsconfig.base.json')) {
  const read = ts.readConfigFile(cfgPath, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(cfgPath));
  return {
    ...parsed.options,
    module: ts.ModuleKind.ESNext, // esbuild resolves and emits the module format
    sourceMap: false,
    inlineSourceMap: false,
    inlineSources: false,
    declaration: false,
    incremental: false,
    isolatedModules: true,
  };
}

export function tscWithMetadata(compilerOptions) {
  return {
    name: 'tsc-decorator-metadata',
    setup(b) {
      b.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
        if (path.includes(`${join('node_modules')}`)) return undefined;
        const source = await readFile(path, 'utf8');
        const out = ts.transpileModule(source, { compilerOptions, fileName: path, reportDiagnostics: true });
        const errors = (out.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error);
        if (errors.length > 0) {
          return {
            errors: errors.map((d) => ({ text: ts.flattenDiagnosticMessageText(d.messageText, '\n'), location: { file: path } })),
          };
        }
        return { contents: out.outputText, loader: 'js' };
      });
    },
  };
}

export function packageName(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// Modules only the api process uses, loaded lazily by libs/platform (HealthModule.forApi imports them on demand). Esbuild
// still bundles a lazy import, which would make every consumer, relay and scheduler image require (and ship) the MongoDB
// and Redis clients. Every other entry gets a stub that fails loudly if it were ever called.
export const API_ONLY_MODULES = /[\\/]api-probe-factories(\.ts)?$/;

export function omitModules(filter) {
  return {
    name: 'omit-api-only-modules',
    setup(b) {
      b.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'omitted-api-only' }));
      b.onLoad({ filter: /.*/, namespace: 'omitted-api-only' }, (args) => ({
        contents: `exports.buildApiProbes = () => { throw new Error('${args.path} is not bundled in this entry (api only)'); };`,
        loader: 'js',
      }));
    },
  };
}

/** Bundles one file; returns the npm packages the bundle requires at runtime. `omit` is a RegExp of import specifiers to stub out. */
export async function bundle({ entryFile, outfile, tsconfig = join(root, 'tsconfig.base.json'), logLevel = 'info', omit }) {
  const result = await build({
    entryPoints: [entryFile],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: true,
    minify: false,
    packages: 'external',
    tsconfig,
    metafile: true,
    plugins: [...(omit ? [omitModules(omit)] : []), tscWithMetadata(readCompilerOptions(tsconfig))],
    logLevel,
  });
  const builtin = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  const externals = new Set();
  for (const out of Object.values(result.metafile.outputs)) {
    for (const imp of out.imports) {
      if (imp.external && !builtin.has(imp.path) && !imp.path.startsWith('node:')) externals.add(packageName(imp.path));
    }
  }
  return [...externals].sort();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const image = imageArg();
  if (!image) {
    console.error('usage: node tools/ci/build-entry.mjs --image=<image>');
    process.exit(2);
  }
  const entry = listEntries(root).find((e) => e.image === image);
  if (!entry) {
    console.error(`no entry point maps to image "${image}". Known: ${listEntries(root).map((e) => e.image).join(', ')}`);
    process.exit(2);
  }
  const outfile = join(root, 'dist', 'entries', image, 'main.js');
  const externals = await bundle({ entryFile: join(root, entry.mainPath), outfile, omit: image === 'api' ? undefined : API_ONLY_MODULES });
  await writeFile(join(dirname(outfile), 'externals.json'), `${JSON.stringify(externals)}
`);
  console.log(`  ${externals.length} external packages -> externals.json`);
}
