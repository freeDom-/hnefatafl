/**
 * Executable safety regression for scripts/browser_probe_safety.mjs.
 *
 * Run directly with `node scripts/test_browser_probe_safety.mjs`; the frontend
 * test suite also spawns it so CI exercises the real Node-only helper.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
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

const secret = 'a'.repeat(64);
let markerText = '';

async function fixtureFingerprint(dataDir) {
  markerText = await readFile(join(dataDir, '.hnefatafl-fixture.json'), 'utf8');
  return createHash('sha256')
    .update(String(dataDir))
    .update(Buffer.from([0]))
    .update(markerText)
    .digest('hex');
}

function listener({ prove = true } = {}) {
  const server = createServer((request, response) => {
    const challenge = request.headers['x-hnefatafl-probe-challenge'];
    if (prove && typeof challenge === 'string') {
      response.setHeader(
        'x-hnefatafl-probe-proof',
        createHmac('sha256', secret).update(challenge).digest('hex'),
      );
      response.setHeader('x-hnefatafl-probe-fixture', fingerprint);
    }
    response.end('probe listener');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

let fingerprint = '';
const servers = [];

async function controlDirectory(root, dataDir, overrides = {}, probe = PROBE) {
  const control = join(
    root,
    `control-${Object.keys(overrides).join('-') || 'plain'}-${Math.random()}`,
  );
  await mkdir(control);
  await writeFile(
    join(control, '.hnefatafl-browser-probe.json'),
    JSON.stringify({ schema: 1, kind: 'hnefatafl-browser-probe', probe, role: 'control' }),
  );
  const server = await listener({ prove: overrides.prove !== false });
  servers.push(server);
  const port = overrides.port ?? server.address().port;
  await writeFile(
    join(control, 'launcher.json'),
    JSON.stringify({
      schema: 1,
      kind: 'hnefatafl-probe-launcher',
      probe,
      host: '127.0.0.1',
      port,
      dataDir,
      pid: process.pid,
      nonce: 'a'.repeat(32),
      secret,
      fixtureFingerprint: fingerprint,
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
  fingerprint = await fixtureFingerprint(data);
  const control = await controlDirectory(root, data);
  const port = JSON.parse(await readFile(join(control, 'launcher.json'), 'utf8')).port;
  const baseUrl = `http://127.0.0.1:${port}`;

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
      baseUrl: `http://user:secret@127.0.0.1:${port}`,
      dataDir: data,
      controlDir: control,
      probe: PROBE,
    }),
    'credentials',
  );
  await rejects(
    safety.assertProbeTarget({
      baseUrl: 'ftp://127.0.0.1:1',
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
      baseUrl,
      dataDir: deployed,
      controlDir: control,
      probe: PROBE,
    }),
    'disposable analysis fixture',
  );
  await rejects(
    safety.assertProbeTarget({
      baseUrl,
      dataDir: data,
      controlDir: await controlDirectory(root, data, {}, 'another-probe'),
      probe: PROBE,
    }),
    'not owned by probe',
  );
  for (const [overrides, needle] of [
    [{ port: 9999 }, 'no verified launcher listener'],
    [{ dataDir: join(root, 'elsewhere') }, 'no valid launcher handshake'],
    [{ pid: 0 }, 'no valid launcher handshake'],
    [{ startedAt: 0 }, 'no valid launcher handshake'],
    [{ nonce: 'short' }, 'no valid launcher handshake'],
    [{ pid: 999_999_999 }, 'no longer running'],
    [{ prove: false }, 'not the disposable launcher'],
    [{ secret: '' }, 'no listener proof material'],
    [{ fixtureFingerprint: 'b'.repeat(64) }, 'another fixture'],
  ]) {
    const caseControl = await controlDirectory(root, data, overrides);
    const casePort = JSON.parse(await readFile(join(caseControl, 'launcher.json'), 'utf8')).port;
    await rejects(
      safety.assertProbeTarget({
        baseUrl: `http://127.0.0.1:${casePort}`,
        dataDir: data,
        controlDir: caseControl,
        probe: PROBE,
      }),
      needle,
    );
  }
  const target = await safety.assertProbeTarget({
    baseUrl,
    dataDir: data,
    controlDir: control,
    probe: PROBE,
  });
  assert.equal(target.port, port);
  assert.equal(target.fixtureDir, data);
  assert.equal(target.launcher.holdAdvisor, true);
  assert.equal(target.launcher.fixtureFingerprint, fingerprint);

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

  const adopted = join(root, 'adopted');
  await mkdir(adopted);
  await writeFile(
    join(adopted, '.hnefatafl-browser-probe.json'),
    JSON.stringify({ schema: 1, kind: 'hnefatafl-browser-probe', probe: PROBE, role: 'profile' }),
  );
  await writeFile(join(adopted, 'keep.txt'), 'preserve');
  const adoptedHandle = await safety.prepareProbeDirectory({
    requested: adopted,
    probe: PROBE,
    role: 'profile',
    label: 'profile',
  });
  assert.equal(adoptedHandle.owned, false);
  assert.equal(adoptedHandle.locked, true);
  assert.equal(await safety.removeProbeDirectory(adoptedHandle, PROBE), false);
  assert.equal(await readFile(join(adopted, 'keep.txt'), 'utf8'), 'preserve');
  await assert.rejects(lstat(join(adopted, '.probe-lock')));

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

  console.log(JSON.stringify({ checks: 26, ok: true }));
} finally {
  for (const server of servers) server.close();
  for (const root of roots) await rm(root, { recursive: true, force: true });
}
