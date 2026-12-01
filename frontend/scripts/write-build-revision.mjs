/** Record the production build revision and asset fingerprint for benchmarks. */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprintProductionBundle, readGitRevision } from '../benchmarks/buildRevision.mjs';

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repository = resolve(frontend, '..');
const revision = readGitRevision(repository);
const fingerprint = await fingerprintProductionBundle(join(frontend, 'dist'));
const record = {
  schema: 1,
  ...revision,
  fingerprint,
  builtAt: new Date().toISOString(),
};
await writeFile(join(frontend, 'dist', 'arena-build.json'), JSON.stringify(record, null, 2) + '\n');

// Authoritative mandatory recovery dependency inventory for this exact build.
const manifest = JSON.parse(
  await readFile(join(frontend, 'dist', '.vite', 'manifest.json'), 'utf8'),
);
const roots = [
  'src/OfflineRecoveryEntry.tsx',
  'src/browserAnalysis/integration.ts',
  'src/browserAnalysis/entry.ts',
  'src/browserAnalysis/recovery.ts',
];
const urls = new Set();
const seen = new Set();
const visit = (key) => {
  if (!key || seen.has(key)) return;
  // The ordinary application fallback is not a recovery dependency; it is loaded
  // only for ordinary online use and must not inflate offline readiness.
  if (key === 'src/AuthenticatedArena.tsx') return;
  seen.add(key);
  const entry = manifest[key];
  if (!entry) return;
  urls.add(`/${entry.file}`);
  for (const css of entry.css ?? []) urls.add(`/${css}`);
  for (const asset of entry.assets ?? []) urls.add(`/${asset}`);
  for (const imported of entry.imports ?? []) visit(imported);
  for (const imported of entry.dynamicImports ?? []) visit(imported);
};
for (const root of roots) visit(root);
const buildId = manifest['index.html']?.file?.split('/').pop() ?? null;
if (!buildId) throw new Error('The production index entry is missing from the manifest');
if (urls.size < 3 || urls.size > 256)
  throw new Error('Recovery dependency inventory is out of bounds');
const inventory = {
  schema: 1,
  buildId,
  urls: [...urls].sort(),
};
await writeFile(
  join(frontend, 'dist', 'analysis-recovery.json'),
  JSON.stringify(inventory, null, 2) + '\n',
);
console.log(
  revision.git
    ? `Recorded build revision ${revision.revision}${revision.dirty ? ' (dirty working tree)' : ''}.`
    : 'Recorded an unverifiable build revision (no git checkout).',
);
