import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('validates probe ownership, control paths and the fixture handshake', () => {
  const output = execFileSync(
    process.execPath,
    [resolve(process.cwd(), '..', 'scripts', 'test_browser_probe_safety.mjs')],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(output.trim())).toEqual({ checks: 26, ok: true });
});
