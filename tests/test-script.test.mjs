import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { buildTestEnv, stepFailure } from '../scripts/test-step.mjs';

test('a step that the limit stops is named as a timeout, with the time it ran, not as a failure', () => {
  const result = spawnSync('sleep', ['5'], { timeout: 100 });
  const message = stepFailure('test:unit', result, 100, 132_400);
  assert.match(message, /^test:unit was stopped at the 0\.1-second limit after 132\.4 s/);
  // The runner reports the files that the stop cut as cancelled; the message says why.
  assert.match(message, /cancelled/);
});

test('a step that exits with an error is a failure with its exit code and the time it ran', () => {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(3)']);
  assert.equal(stepFailure('test:unit', result, 1000, 2_040), 'test:unit failed with exit code 3 after 2.0 s');
});

test('a step that a signal from outside stops names the signal', () => {
  const result = spawnSync('sh', ['-c', 'kill -TERM $$']);
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(stepFailure('test:unit', result, 1000, 300), 'test:unit was stopped by SIGTERM after 0.3 s');
});

test('a step that passes is no failure', () => {
  assert.equal(stepFailure('test:unit', spawnSync(process.execPath, ['-e', '']), 1000, 10), undefined);
});

test('buildTestEnv forwards external CI markers only when strictly true and strips unrelated secrets', () => {
  const env = buildTestEnv(
    {
      PATH: '/usr/bin',
      GITHUB_ACTIONS: 'true',
      GITLAB_CI: 'false',
      BUILDKITE: 'true',
      OPENAI_API_KEY: 'secret-value',
    },
    { home: '/tmp/fake-home', runTmp: '/tmp/fake-run', compileCache: '/tmp/fake-cache', shard: undefined },
  );
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.BUILDKITE, 'true');
  assert.equal('GITLAB_CI' in env, false);
  assert.equal('OPENAI_API_KEY' in env, false);
  assert.equal(env.CI, 'true');
  assert.equal(env.HOME, '/tmp/fake-home');
});

test('buildTestEnv omits external CI markers when unset', () => {
  const env = buildTestEnv(
    { PATH: '/usr/bin' },
    { home: '/tmp/fake-home', runTmp: '/tmp/fake-run', compileCache: '/tmp/fake-cache', shard: undefined },
  );
  assert.equal('GITHUB_ACTIONS' in env, false);
  assert.equal('GITLAB_CI' in env, false);
  assert.equal('BUILDKITE' in env, false);
});
