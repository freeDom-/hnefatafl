/**
 * Executable safety regression for scripts/browser_probe_safety.mjs.
 *
 * Run directly with `node scripts/test_browser_probe_safety.mjs`; the frontend
 * test suite also spawns it so CI exercises the real Node-only helper.
 */
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const safety = await import(
  pathToFileURL(resolve(import.meta.dirname, 'browser_probe_safety.mjs')).href
);
const PROBE = 'verify_probe_safety_test';
const roots = [];

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), 'hnefatafl-probe-safety-test-'));
  roots.push(root);
  return root;
}

async function fixture(root) {
  const data = join(root, 'fixture');
  await mkdir(data);
  await writeFile(
    join(data, '.hnefatafl-fixture.json'),
    JSON.stringify({ schema: 1, kind: 'hnefatafl-browser-analysis-fixture', disposable: true }),
  );
  return data;
}

async function controlDirectory(root, dataDir, overrides = {}, probe = PROBE) {
  const control = join(root, `control-${Object.keys(overrides).join('-') || 'plain'}-${Math.random()}`);
  await mkdir(control);
  await writeFile(
    join(control, '.hnefatafl-browser-probe.json'),
    JSON.stringify({ schema: 1, kind: 'hnefatafl-browser-probe', probe, role: 'control' }),
  );
  await writeFile(
    join(control, 'launcher.json'),
    JSON.stringify({
      schema: 1,
      kind: 'hnefatafl-probe-launcher',
      probe,
      host: '127.0.0.1',
      port: 8823,
      dataDir,
      pid: process.pid,
      nonce: 'a'.repeat(32),
      startedAt: Date.now(),
      holdAdvisor: true,
      ...overrides,
    }),
  );
  return control;
}

async function rejects(promise, needle) {
  await assert.rejects(promise, (error) => {
    assert.match(String(error?.message ?? error), new RegExp(needle));
    return true;
  });
}

try {
  const root = await scratch();
  const data = await fixture(root);
  const control = await controlDirectory(root, data);

  // Target restriction and fixture/launcher handshake.
  await rejects(
    safety.assertProbeTarget({
      baseUrl: 'http://example.test:8823',
      dataDir: data,
      controlDir: control,
      probe: PROBE,
    }),
    'non-loopback',
  );
  await rejects(
    safety.assertProbeTarget({
      baseUrl: 'http://user:secret@127.0.0.1:8823',
      dataDir: data,
      controlDir: control,
      probe: PROBE,
    }),
    'credentials',
  );
  await rejects(
    safety.assertProbeTarget({
      baseUrl: 'ftp://127.0.0.1:8823',
      dataDir: data,
      controlDir: control,
      probe: PROBE,
    }),
    'protocol',
  );
  const deployed = join(root, 'deployed');
  await mkdir(deployed);
  await rejects(
    safety.assertProbeTarget({
      baseUrl: 'http://127.0.0.1:8823',
      dataDir: deployed,
      controlDir: control,
      probe: PROBE,
    }),
    'disposable analysis fixture',
  );
  await rejects(
    safety.assertProbeTarget({
      baseUrl: 'http://127.0.0.1:8823',
      dataDir: data,
      controlDir: await controlDirectory(root, data, {}, 'another-probe'),
      probe: PROBE,
    }),
    'not owned by probe',
  );
  for (const [overrides, needle] of [
    [{ port: 9999 }, 'no valid launcher handshake'],
    [{ dataDir: join(root, 'elsewhere') }, 'no valid launcher handshake'],
    [{ pid: 0 }, 'no valid launcher handshake'],
    [{ startedAt: 0 }, 'no valid launcher handshake'],
    [{ nonce: 'short' }, 'no valid launcher handshake'],
    [{ pid: 999_999_999 }, 'no longer running'],
  ]) {
    await rejects(
      safety.assertProbeTarget({
        baseUrl: 'http://127.0.0.1:8823',
        dataDir: data,
        controlDir: await controlDirectory(root, data, overrides),
        probe: PROBE,
      }),
      needle,
    );
  }
  const target = await safety.assertProbeTarget({
    baseUrl: 'http://127.0.0.1:8823',
    dataDir: data,
    controlDir: control,
    probe: PROBE,
  });
  assert.equal(target.port, 8823);
  assert.equal(target.fixtureDir, data);
  assert.equal(target.launcher.holdAdvisor, true);

  // Ownership-bound profile directories.
  const handle = await safety.prepareProbeDirectory({
    probe: PROBE,
    role: 'profile',
    label: 'profile',
  });
  assert.equal(handle.owned, true);
  const marker = JSON.parse(
    await readFile(join(handle.path, '.hnefatafl-browser-probe.json'), 'utf8'),
  );
  assert.equal(marker.probe, PROBE);
  assert.equal(marker.role, 'profile');
  assert.equal(await safety.removeProbeDirectory(handle, PROBE), true);
  await assert.rejects(lstat(handle.path));

  const unowned = join(root, 'unowned');
  await mkdir(unowned);
  await writeFile(join(unowned, 'important.txt'), 'keep');
  await rejects(
    safety.prepareProbeDirectory({
      requested: unowned,
      probe: PROBE,
      role: 'profile',
      label: 'profile',
    }),
    'without this probe',
  );
  assert.equal(await readFile(join(unowned, 'important.txt'), 'utf8'), 'keep');

  const linked = join(root, 'linked');
  await symlink(unowned, linked);
  await rejects(
    safety.prepareProbeDirectory({
      requested: linked,
      probe: PROBE,
      role: 'profile',
      label: 'profile',
    }),
    'not a plain directory',
  );

  const locked = join(root, 'locked');
  await mkdir(locked);
  await writeFile(
    join(locked, '.hnefatafl-browser-probe.json'),
    JSON.stringify({ schema: 1, kind: 'hnefatafl-browser-probe', probe: PROBE, role: 'profile' }),
  );
  await writeFile(join(locked, '.probe-lock'), JSON.stringify({ pid: process.pid }));
  await rejects(
    safety.prepareProbeDirectory({
      requested: locked,
      probe: PROBE,
      role: 'profile',
      label: 'profile',
    }),
    'already in use or stale',
  );

  const changed = await safety.prepareProbeDirectory({
    probe: PROBE,
    role: 'profile',
    label: 'profile',
  });
  await writeFile(
    join(changed.path, '.hnefatafl-browser-probe.json'),
    JSON.stringify({ schema: 1, kind: 'hnefatafl-browser-probe', probe: 'other', role: 'profile' }),
  );
  await rejects(safety.removeProbeDirectory(changed, PROBE), 'ownership marker no longer matches');

  // Control file ownership and path roles.
  await rejects(
    safety.assertControlFile({
      controlDir: control,
      filePath: join(root, 'release'),
      role: 'release file',
    }),
    'not a direct child',
  );
  await rejects(
    safety.assertControlFile({
      controlDir: control,
      filePath: join(control, '..', 'release'),
      role: 'release file',
    }),
    'not a direct child',
  );
  await rejects(
    safety.assertControlFile({
      controlDir: control,
      filePath: join(control, 'launcher.json'),
      role: 'release file',
    }),
    'reserved',
  );
  await rejects(
    safety.assertControlFile({
      controlDir: control,
      filePath: join(control, 'release'),
      role: 'barrier log',
      sibling: join(control, 'release'),
    }),
    'must differ',
  );
  await writeFile(join(control, 'target'), 'x');
  await symlink(join(control, 'target'), join(control, 'link'));
  await rejects(
    safety.assertControlFile({
      controlDir: control,
      filePath: join(control, 'link'),
      role: 'release file',
    }),
    'symbolic link',
  );

  // Directory separation.
  assert.throws(
    () => safety.assertDistinctDirectories('/tmp/a', 'profile', '/tmp/a/control', 'control'),
    /must not overlap/,
  );
  assert.doesNotThrow(() =>
    safety.assertDistinctDirectories('/tmp/a', 'profile', '/tmp/b', 'control'),
  );

  console.log(JSON.stringify({ checks: 20, ok: true }));
} finally {
  for (const root of roots) await rm(root, { recursive: true, force: true });
}
