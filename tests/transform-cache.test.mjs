import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { agentRoot } from './support/pi-runtime.mjs';
import { TEST_TRANSFORM_CACHE } from './support/transform-cache.mjs';

test('the test transform cache is per Pi version, so an upgrade does not reuse old transforms', () => {
  const { version } = JSON.parse(readFileSync(join(agentRoot, 'package.json'), 'utf8'));
  assert.match(basename(TEST_TRANSFORM_CACHE), new RegExp(`^pi-extras-test-jiti-pi-${version.replaceAll('.', '\\.')}(-jiti-\\d+\\.\\d+\\.\\d+)?$`));
});

test('PI_TEST_CACHE_DIR places TEST_TRANSFORM_CACHE outside node_modules', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'transform-cache-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ['-e', 'import("./tests/support/transform-cache.mjs").then((m) => console.log(m.TEST_TRANSFORM_CACHE))'], {
    encoding: 'utf8',
    env: { ...process.env, PI_TEST_CACHE_DIR: dir },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(dirname(result.stdout.trim()), dir);
});
