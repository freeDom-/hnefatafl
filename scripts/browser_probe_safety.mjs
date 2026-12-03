/**
 * Shared ownership and safety helpers for production-browser probes.
 *
 * Probes must never recursively delete an arbitrary caller-supplied directory.
 * Every profile or control directory used by a probe is either created
 * exclusively by the probe or carries an explicit ownership marker naming the
 * probe that created it. Cleanup only removes directories whose marker matches.
 *
 * Passwords are read from BROWSER_ANALYSIS_PASSWORD so they do not appear in
 * documented or recorded command lines.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export const PROBE_MARKER = '.hnefatafl-browser-probe.json';
const PROBE_KIND = 'hnefatafl-browser-probe';

function markerPayload(probe, role) {
  return {
    schema: 1,
    kind: PROBE_KIND,
    probe,
    role,
    createdBy: basename(process.argv[1] ?? 'probe'),
    createdAt: new Date().toISOString(),
  };
}

async function readMarker(directory) {
  try {
    const value = JSON.parse(await readFile(join(directory, PROBE_MARKER), 'utf8'));
    if (!value || typeof value !== 'object') return null;
    return value;
  } catch {
    return null;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function ownedBy(directory, probe) {
  const marker = await readMarker(directory);
  return Boolean(
    marker && marker.schema === 1 && marker.kind === PROBE_KIND && marker.probe === probe,
  );
}

/**
 * Return a directory this probe owns.
 *
 * - No request: a unique directory is created below the OS temporary directory.
 * - Requested and absent: created exclusively and marked.
 * - Requested and existing: it must already carry this probe's ownership
 *   marker; an unrelated or pre-existing directory is rejected, never deleted.
 */
export async function ownedDirectory(requested, probe, role) {
  if (!requested) {
    const directory = await mkdtemp(join(tmpdir(), `hnefatafl-${probe}-`));
    await writeFile(
      join(directory, PROBE_MARKER),
      `${JSON.stringify(markerPayload(probe, role), null, 2)}\n`,
      'utf8',
    );
    return directory;
  }
  const directory = resolve(requested);
  if (await exists(directory)) {
    if (!(await ownedBy(directory, probe))) {
      throw new Error(
        `Refusing to use ${directory} for ${role}: it exists without this probe's ownership marker`,
      );
    }
    return directory;
  }
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, PROBE_MARKER),
    `${JSON.stringify(markerPayload(probe, role), null, 2)}\n`,
    'utf8',
  );
  return directory;
}

/** Remove a probe-owned directory; refuse anything else. */
export async function removeOwnedDirectory(directory, probe) {
  if (!directory) return false;
  if (!(await ownedBy(directory, probe))) {
    throw new Error(
      `Refusing to delete ${directory}: it does not carry this probe's ownership marker`,
    );
  }
  await rm(directory, { recursive: true, force: true });
  return true;
}

/** A password is never accepted from the recorded command line. */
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
