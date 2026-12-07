import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('measures live worker WASM capacity and reports unavailable observations', () => {
  const output = execFileSync(
    process.execPath,
    [resolve(process.cwd(), '..', 'scripts', 'test_browser_analysis_wasm_capacity.mjs')],
    { encoding: 'utf8' },
  );
  expect(JSON.parse(output.trim())).toEqual({ checks: 45, ok: true });
});
