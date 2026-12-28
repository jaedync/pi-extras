import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseConcurrency, parseShard, selectedCommands } from './test-files.mjs';
import { STEP_LIMIT_MS, buildTestEnv, stepFailure } from './test-step.mjs';
import { runTmpDir, sharedLeakWarning, testTmpPrefixes, tmpLeakFailure } from './tmp-guard.mjs';

const concurrency = process.env.PI_TEST_SERIAL === '1' ? 1 : parseConcurrency(process.env.PI_TEST_CONCURRENCY);
// CI splits test:unit over jobs with PI_TEST_SHARD=i/n (scripts/test-files.mjs) and sets PI_TEST_UNIT_ONLY=1 so side
// checks run in parallel jobs instead of lengthening shard 1.
const shard = parseShard(process.env.PI_TEST_SHARD);
const commands = selectedCommands(shard, process.env.PI_TEST_UNIT_ONLY === '1');
const sharedBefore = readdirSync(tmpdir());
const home = mkdtempSync(join(tmpdir(), 'pi-extras-tests-'));
const runTmp = runTmpDir();
const compileCache = process.env.NODE_COMPILE_CACHE ? resolve(process.env.NODE_COMPILE_CACHE) : join(runTmp, 'node-compile-cache');
// Keep real account state and tokens outside every test process.
const env = buildTestEnv(process.env, { home, runTmp, compileCache, shard });
try {
  // lint:slop first: it takes under a second and names a new slop site before the long suites run.
  for (const command of commands) {
    const args = ['run', command, ...(concurrency && command === 'test:unit' ? ['--', `--test-concurrency=${concurrency}`] : [])];
    // Vitest keeps a temp folder of its own module cache in TMPDIR; give it one inside the home that this script removes.
    const stepTmp = command === 'test:kagi' ? join(home, 'kagi-tmp') : env.TMPDIR;
    mkdirSync(stepTmp, { recursive: true });
    const started = Date.now();
    const result = spawnSync('npm', args, { env: { ...env, TMPDIR: stepTmp }, stdio: 'inherit', timeout: STEP_LIMIT_MS });
    const failure = stepFailure(command, result, STEP_LIMIT_MS, Date.now() - started);
    if (failure) {
      console.error(failure);
      process.exitCode = 1;
      break;
    }
  }
  checkTmpLeaks();
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(runTmp, { recursive: true, force: true });
}

function checkTmpLeaks() {
  const failure = tmpLeakFailure(runTmp);
  if (failure) {
    console.error(failure);
    process.exitCode = 1;
  }
  const warning = sharedLeakWarning(sharedBefore, readdirSync(tmpdir()), testTmpPrefixes('tests'));
  if (warning) console.error(warning);
}
