// Post-build step: make a built dist self-contained.
//
// The workspace packages (packages/*) are private and never published on
// their own, but compiled code imports them by bare specifier
// (`@nosana/container-orchestrator`). In dev that resolves through the
// workspace symlink to the package's TypeScript source; a published install
// or an image has no such link and no TypeScript. tsc emits each package
// under <dist>/packages/<dir>/src, so this rewrites the bare specifiers in
// the emitted files to relative paths into that output.
//
// Usage: node scripts/rewrite-dist-imports.mjs <distDir>
// `@nosana/sdk` is a real published dependency and stays bare.
import fs from 'fs';
import path from 'path';

const distDir = path.resolve(process.cwd(), process.argv[2] ?? 'dist');
const packagesDir = path.resolve(process.cwd(), 'packages');

// specifier -> emitted entry point, for every `exports` entry of every
// workspace package tsc emitted (`@nosana/job-runtime`,
// `@nosana/job-runtime/taskManager`, ...). Entries tsc did not emit stay in
// `missing`: an import of one would never resolve at runtime. Published
// @nosana packages (sdk, ssh, ipfs, ...) are not workspace packages and stay
// bare.
const targets = {};
const missing = new Set();
for (const dir of fs.readdirSync(packagesDir)) {
  const manifest = path.join(packagesDir, dir, 'package.json');
  if (!fs.existsSync(manifest)) continue;
  const { name, exports = { '.': './src/index.ts' } } = JSON.parse(
    fs.readFileSync(manifest, 'utf8'),
  );
  for (const [subpath, source] of Object.entries(exports)) {
    const specifier = path.posix.join(name, subpath);
    const entry = path.join(distDir, 'packages', dir, source.replace(/\.ts$/, '.js'));
    if (fs.existsSync(entry)) targets[specifier] = entry;
    else missing.add(specifier);
  }
}

function walk(dir, files = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, files);
    else if (e.name.endsWith('.js') || e.name.endsWith('.d.ts')) files.push(p);
  }
  return files;
}

function relSpecifier(fromFile, toFile) {
  let rel = path.relative(path.dirname(fromFile), toFile);
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

const specifier = (name) =>
  new RegExp(`(from\\s+['"])${name.replace(/[/-]/g, '\\$&')}(['"])`, 'g');

let changed = 0;
const unresolved = new Set();
for (const file of walk(distDir)) {
  const original = fs.readFileSync(file, 'utf8');
  let updated = original;
  for (const [name, entry] of Object.entries(targets)) {
    updated = updated.replace(specifier(name), (_m, pre, post) =>
      pre + relSpecifier(file, entry) + post,
    );
  }
  for (const m of updated.matchAll(/from\s+['"](@nosana\/[\w./-]+)['"]/g)) {
    if (missing.has(m[1])) unresolved.add(`${m[1]} in ${file}`);
  }
  if (updated !== original) {
    fs.writeFileSync(file, updated);
    changed++;
  }
}

if (unresolved.size > 0) {
  console.error('rewrite-dist-imports: bare workspace imports left in dist:');
  for (const u of unresolved) console.error('  ' + u);
  process.exit(1);
}
console.log(`rewrite-dist-imports: rewrote ${changed} file(s) under ${distDir}`);
