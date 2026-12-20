#!/usr/bin/env node
/**
 * build-transpile.mjs: the App Runner build's compile step. It transpiles
 * only and does NOT type check.
 *
 * WHY: `tsc -p tsconfig.build.json` type checks the whole program while it
 * emits, and peaks at ~3.7 GB. That is more than App Runner's first build
 * instance allows. Every code deploy from 2026-11-09 to 2026-12-20 was killed
 * there (exit 137), then App Runner retried on a larger instance, which added
 * ~2 to 2.5 min per deploy. This script turns each file into JS on its own
 * with TypeScript's transpileModule (the same emitter tsc uses, and no new
 * dependency), so memory stays at a few hundred MB.
 *
 * THE TYPE CHECK IS NOT GONE. It moved: `pnpm typecheck:build` (tsc --noEmit
 * on the same tsconfig) is a REQUIRED step before every backend push. See
 * docs/deploy/backend-deploy-checklist.md.
 *
 * Safe for this codebase because `tsc -p tsconfig.build.json --noEmit
 * --isolatedModules` reports 0 errors (checked 2026-12-20). There are no
 * decorators, no enums, no type-only re-exports, no JSON imports and no path
 * aliases. If someone adds one of those, typecheck:build with
 * --isolatedModules is the check that catches it.
 *
 * Output is meant to match tsc's: same files, same .js, same .js.map.
 * Usage: node scripts/build-transpile.mjs [tsconfig path, default tsconfig.build.json]
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const started = Date.now();
const configPath = path.resolve(process.argv[2] || "tsconfig.build.json");

const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    process.exit(1);
  },
});
if (!parsed) process.exit(1);
if (parsed.errors.length) {
  for (const d of parsed.errors) console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  process.exit(1);
}

const options = parsed.options;
const rootDir = options.rootDir;
const outDir = options.outDir;
if (!rootDir || !outDir) {
  console.error("[build-transpile] tsconfig must set rootDir and outDir");
  process.exit(1);
}

// transpileModule has no file system, so under module NodeNext it cannot read
// package.json "type" and would decide every .ts is CommonJS. The package is
// "type": "module", and for ES modules NodeNext emits exactly what ES2022 does,
// so emit as ES2022. moduleDetection "force" treats a file with no
// import/export as a module (tsc adds `export {};` there under NodeNext too).
const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(configPath), "package.json"), "utf8"));
if (pkg.type !== "module") {
  console.error('[build-transpile] expects package.json "type": "module"');
  process.exit(1);
}
const compilerOptions = {
  ...options,
  module: ts.ModuleKind.ES2022,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  moduleDetection: ts.ModuleDetectionKind.Force,
  noEmit: false,
  declaration: false,
};

const failures = [];
let written = 0;

for (const file of parsed.fileNames) {
  if (file.endsWith(".d.ts")) continue;
  if (!/\.ts$/.test(file) || /\.(mts|cts|tsx)$/.test(file)) {
    failures.push(`${file}: unsupported extension (only .ts is handled)`);
    continue;
  }
  const rel = path.relative(rootDir, file);
  if (rel.startsWith("..")) {
    failures.push(`${file}: outside rootDir ${rootDir}`);
    continue;
  }
  const outJs = path.join(outDir, rel.replace(/\.ts$/, ".js"));
  const source = fs.readFileSync(file, "utf8");
  const result = ts.transpileModule(source, {
    compilerOptions,
    fileName: file,
    reportDiagnostics: true,
  });
  for (const d of result.diagnostics || []) {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    if (d.category === ts.DiagnosticCategory.Error) failures.push(`${rel}: ${msg}`);
  }

  fs.mkdirSync(path.dirname(outJs), { recursive: true });
  fs.writeFileSync(outJs, result.outputText);
  written++;

  if (result.sourceMapText) {
    // Match tsc: "file" is the .js name, "sources" is the .ts relative to the map.
    const map = JSON.parse(result.sourceMapText);
    map.file = path.basename(outJs);
    map.sources = [path.relative(path.dirname(outJs), file).split(path.sep).join("/")];
    fs.writeFileSync(`${outJs}.map`, JSON.stringify(map));
  }
}

if (failures.length) {
  console.error(`[build-transpile] ${failures.length} error(s):`);
  for (const f of failures) console.error("  " + f);
  process.exit(1);
}

console.log(
  `[build-transpile] ${written} files -> ${path.relative(process.cwd(), outDir) || outDir} ` +
    `in ${((Date.now() - started) / 1000).toFixed(1)}s, heap ${Math.round(process.memoryUsage().rss / 1048576)} MB rss`,
);
