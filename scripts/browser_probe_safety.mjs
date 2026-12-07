/**
 * Shared ownership, path and target validation for production-browser probes.
 *
 * Safety contract:
 * - A probe never deletes an arbitrary caller-supplied directory. Profile
 *   directories are created by the probe (or adopted only when they carry this
 *   probe's ownership marker and no active lock), and cleanup re-checks the
 *   marker, the resolved non-symlink path and the lock before removal.
 * - Release and barrier-log files must be direct children of the probe-owned
 *   control directory, must not be symlinks and must not collide with the
 *   ownership/launcher metadata or with each other.
 * - The probe target must be a loopback address whose disposable data directory
 *   is a marked fixture and whose control directory carries a live launcher
 *   handshake for exactly this probe, port and data directory. A credential is
 *   never sent to an unintended target.
 * - Passwords come from BROWSER_ANALYSIS_PASSWORD so they never appear in
 *   recorded command lines.
 */
import { createHash, createHmac } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const PROBE_MARKER = '.hnefatafl-browser-probe.json';
export const LAUNCHER_MARKER = 'launcher.json';
const PROBE_KIND = 'hnefatafl-browser-probe';
const LAUNCHER_KIND = 'hnefatafl-probe-launcher';
const FIXTURE_MARKER = '.hnefatafl-fixture.json';
const FIXTURE_KIND = 'hnefatafl-browser-analysis-fixture';
const LAUNCHER_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const RESERVED_CONTROL_NAMES = new Set([PROBE_MARKER, LAUNCHER_MARKER, '.probe-lock']);

function identity() {
  return basename(process.argv[1] ?? 'probe');
}

function nonce() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

export function probePassword() {
  const password = process.env.BROWSER_ANALYSIS_PASSWORD;
  if (!password) {
    throw new Error(
      'Set BROWSER_ANALYSIS_PASSWORD to the disposable fixture administrator password',
    );
  }
  return password;
}

/** Reject unknown command-line flags so a typo cannot silently change a probe. */
export function rejectUnknownArguments(allowed) {
  const known = new Set(allowed);
  for (let index = 2; index < process.argv.length; index += 1) {
    const value = process.argv[index];
    if (!value.startsWith('--')) continue;
    const name = value.slice(2).split('=')[0];
    if (!known.has(name)) throw new Error(`Unknown argument --${name}`);
  }
}

async function readJson(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

async function pathKind(path) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return 'symlink';
    if (info.isDirectory()) return 'directory';
    if (info.isFile()) return 'file';
    return 'other';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'inaccessible';
  }
}

function ownedBy(marker, probe, role) {
  return Boolean(
    marker &&
      marker.schema === 1 &&
      marker.kind === PROBE_KIND &&
      marker.probe === probe &&
      (role === undefined || marker.role === role),
  );
}

function within(parent, child) {
  const base = `${resolve(parent)}/`;
  return resolve(child).startsWith(base) || resolve(child) === resolve(parent);
}

/** A directory must not be a filesystem root, the workspace or the fixture. */
function assertSafeLocation(path, label) {
  const resolved = resolve(path);
  if (resolved === resolve('/') || resolved === resolve(tmpdir())) {
    throw new Error(`Refusing to use ${resolved} as ${label}`);
  }
  if (resolved === resolve(process.cwd())) {
    throw new Error(`Refusing to use the working directory as ${label}`);
  }
}

/**
 * Prepare a probe-exclusive directory (profile).
 *
 * Returns `{ path, owned }`. Cleanup must pass the returned handle to
 * `removeProbeDirectory`; only directories created or adopted by this probe and
 * protected by its lock are removed.
 */
export async function prepareProbeDirectory({ requested, probe, role, label = role }) {
  if (role !== 'profile' && role !== 'control') {
    throw new Error(`Unsupported probe directory role: ${role}`);
  }
  const create = async (path) => {
    const lock = await open(join(path, '.probe-lock'), 'wx').catch((error) => {
      if (error?.code === 'EEXIST') {
        throw new Error(`${path} is already in use by another probe process`);
      }
      throw error;
    });
    await lock.writeFile(
      `${JSON.stringify({ schema: 1, kind: PROBE_KIND, probe, pid: process.pid, nonce: nonce(), at: Date.now() })}\n`,
    );
    await lock.close();
    await writeFile(
      join(path, PROBE_MARKER),
      `${JSON.stringify(
        { schema: 1, kind: PROBE_KIND, probe, role, createdBy: identity(), createdAt: new Date().toISOString() },
        null,
        2,
      )}\n`,
      'utf8',
    );
    return { path, owned: true, locked: true };
  };

  if (!requested) {
    const path = await mkdtemp(join(tmpdir(), `hnefatafl-${probe}-`));
    return create(path);
  }
  const path = resolve(requested);
  assertSafeLocation(path, label);
  const kind = await pathKind(path);
  if (kind === 'missing') {
    await mkdir(path, { recursive: true });
    return create(path);
  }
  if (kind !== 'directory') {
    throw new Error(`Refusing to use ${path} as ${label}: not a plain directory (${kind})`);
  }
  const marker = await readJson(join(path, PROBE_MARKER));
  if (!ownedBy(marker, probe)) {
    throw new Error(
      `Refusing to use ${path} as ${label}: it exists without this probe's ownership marker`,
    );
  }
  if (marker.role !== role) {
    throw new Error(
      `Refusing to use ${path} as ${label}: the directory is owned with role ${String(marker.role)}`,
    );
  }
  if (role === 'profile') {
    if ((await pathKind(join(path, '.probe-lock'))) !== 'missing') {
      throw new Error(`${path} is already in use or stale; remove it explicitly before reuse`);
    }
    const handle = await open(join(path, '.probe-lock'), 'wx');
    await handle.writeFile(
      `${JSON.stringify({ schema: 1, kind: PROBE_KIND, probe, pid: process.pid, nonce: nonce(), at: Date.now() })}\n`,
    );
    await handle.close();
    // Adopted directories are not deleted, but this probe's lock must still be
    // released at teardown.
    return { path, owned: false, locked: true };
  }
  // Control directories are created by the launcher and remain owned by it.
  return { path, owned: false };
}

/**
 * Release this probe's lock and remove the directory only when the probe also
 * owns it. An adopted profile directory keeps its content but never keeps a
 * stale lock after teardown.
 */
export async function removeProbeDirectory(handle, probe) {
  if (!handle?.path) return false;
  const kind = await pathKind(handle.path);
  if (kind !== 'directory') {
    if (!handle.owned) return false;
    throw new Error(`Refusing to delete ${handle.path}: no longer a plain directory`);
  }
  const lockPath = join(handle.path, '.probe-lock');
  if (handle.locked && (await pathKind(lockPath)) !== 'missing') {
    const lock = await readJson(lockPath);
    if (lock && lock.pid !== process.pid) {
      throw new Error(`Refusing to release ${handle.path}: another probe process owns the lock`);
    }
    await rm(lockPath, { force: true });
  }
  if (!handle.owned) return false;
  const marker = await readJson(join(handle.path, PROBE_MARKER));
  if (!ownedBy(marker, probe)) {
    throw new Error(`Refusing to delete ${handle.path}: ownership marker no longer matches`);
  }
  await rm(join(handle.path, PROBE_MARKER), { force: true });
  await rm(handle.path, { recursive: true, force: true });
  return true;
}

function fixtureFingerprint(fixtureDir, markerText) {
  return createHash('sha256')
    .update(String(fixtureDir))
    .update(Buffer.from([0]))
    .update(markerText)
    .digest('hex');
}

/**
 * Prove that the HTTP listener on the target port is the disposable launcher
 * that wrote this handshake: a fresh challenge must return an HMAC computed
 * with the launcher-only secret, bound to the same fixture fingerprint.
 */
async function assertListenerIdentity(url, launcher, fixtureDir, markerText) {
  if (
    typeof launcher.secret !== 'string' ||
    !/^[0-9a-f]{64}$/.test(launcher.secret) ||
    typeof launcher.fixtureFingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(launcher.fixtureFingerprint)
  ) {
    throw new Error('Refusing target: the launcher handshake has no listener proof material');
  }
  const expectedFixture = fixtureFingerprint(fixtureDir, markerText);
  if (launcher.fixtureFingerprint !== expectedFixture) {
    throw new Error('Refusing target: the launcher handshake belongs to another fixture');
  }
  const challenge = nonce();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let response;
  try {
    response = await fetch(new URL('/', url).href, {
      headers: { accept: 'text/html', 'x-hnefatafl-probe-challenge': challenge },
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch {
    throw new Error('Refusing target: no verified launcher listener answered on this port');
  } finally {
    clearTimeout(timer);
  }
  const proof = response.headers.get('x-hnefatafl-probe-proof');
  const fixture = response.headers.get('x-hnefatafl-probe-fixture');
  const expectedProof = createHmac('sha256', launcher.secret).update(challenge).digest('hex');
  if (proof !== expectedProof || fixture !== expectedFixture) {
    throw new Error(
      'Refusing target: the HTTP listener is not the disposable launcher that owns this handshake',
    );
  }
  return { fixtureFingerprint: expectedFixture };
}

/**
 * Validate one control file path (release file or barrier log) before any
 * writing or deletion. It must be a direct child of the control directory, must
 * be a regular non-symlink path and must not collide with metadata or another
 * role.
 */
export async function assertControlFile({ controlDir, filePath, role, sibling = null }) {
  const control = resolve(controlDir);
  const target = resolve(filePath);
  if (dirname(target) !== control) {
    throw new Error(`Refusing ${role} ${target}: it is not a direct child of ${control}`);
  }
  if (RESERVED_CONTROL_NAMES.has(basename(target))) {
    throw new Error(`Refusing ${role} ${target}: the name is reserved for probe metadata`);
  }
  if (sibling && resolve(sibling) === target) {
    throw new Error(`Refusing ${role} ${target}: release and barrier log must differ`);
  }
  const kind = await pathKind(target);
  if (kind === 'symlink') throw new Error(`Refusing ${role} ${target}: it is a symbolic link`);
  if (kind !== 'missing' && kind !== 'file') {
    throw new Error(`Refusing ${role} ${target}: it is not a regular file (${kind})`);
  }
  return target;
}

/**
 * Validate the probe target and its fixture/launcher handshake before
 * authentication or any mutation.
 */
export async function assertProbeTarget({ baseUrl, dataDir, controlDir, probe }) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid probe base URL: ${baseUrl}`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`Unsupported probe protocol: ${url.protocol}`);
  }
  if (!LOOPBACK.has(url.hostname)) {
    throw new Error(
      `Refusing to send fixture credentials to non-loopback target ${url.hostname}`,
    );
  }
  if (url.username || url.password) {
    throw new Error('Refusing a probe base URL that embeds credentials');
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));

  const fixtureDir = resolve(dataDir);
  const fixtureKind = await pathKind(fixtureDir);
  const fixture = await readJson(join(fixtureDir, FIXTURE_MARKER));
  if (
    fixtureKind !== 'directory' ||
    !fixture ||
    fixture.schema !== 1 ||
    fixture.kind !== FIXTURE_KIND ||
    fixture.disposable !== true
  ) {
    throw new Error(`Refusing target: ${fixtureDir} is not a disposable analysis fixture`);
  }

  const control = resolve(controlDir);
  assertSafeLocation(control, 'the probe control directory');
  const controlKind = await pathKind(control);
  if (controlKind !== 'directory') {
    throw new Error(
      `Refusing target: the control directory ${control} is missing or not a plain directory (${controlKind})`,
    );
  }
  if (within(control, fixtureDir) || within(fixtureDir, control)) {
    throw new Error('The control directory and the disposable fixture must not overlap');
  }
  const marker = await readJson(join(control, PROBE_MARKER));
  if (!ownedBy(marker, probe)) {
    throw new Error(`Refusing target: ${control} is not owned by probe ${probe}`);
  }
  const launcher = await readJson(join(control, LAUNCHER_MARKER));
  if (
    !launcher ||
    launcher.schema !== 1 ||
    launcher.kind !== LAUNCHER_KIND ||
    launcher.probe !== probe ||
    launcher.port !== port ||
    typeof launcher.dataDir !== 'string' ||
    resolve(launcher.dataDir) !== fixtureDir ||
    typeof launcher.nonce !== 'string' ||
    launcher.nonce.length < 16 ||
    !Number.isSafeInteger(launcher.pid) ||
    launcher.pid <= 0 ||
    typeof launcher.startedAt !== 'number' ||
    Date.now() - launcher.startedAt > LAUNCHER_MAX_AGE_MS ||
    Date.now() - launcher.startedAt < -60_000
  ) {
    throw new Error(
      `Refusing target: ${control} carries no valid launcher handshake for ${probe} on port ${port}`,
    );
  }
  try {
    process.kill(launcher.pid, 0);
  } catch {
    throw new Error(
      `Refusing target: the launcher process recorded in ${control} is no longer running`,
    );
  }
  const markerText = await readFile(join(fixtureDir, FIXTURE_MARKER), 'utf8');
  const listener = await assertListenerIdentity(url, launcher, fixtureDir, markerText);
  return {
    baseUrl: url.origin,
    port,
    fixtureDir,
    controlDir: control,
    launcher: {
      pid: launcher.pid,
      nonce: launcher.nonce,
      startedAt: launcher.startedAt,
      holdAdvisor: launcher.holdAdvisor === true,
      fixtureFingerprint: listener.fixtureFingerprint,
    },
  };
}

/** Assert two caller-supplied directories are distinct and not nested. */
export function assertDistinctDirectories(first, firstLabel, second, secondLabel) {
  if (within(first, second) || within(second, first)) {
    throw new Error(`${firstLabel} and ${secondLabel} must not overlap`);
  }
}

export { realpath, stat };
