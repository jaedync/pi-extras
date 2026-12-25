import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const HOOK = resolve('.githooks/pre-push');
const ZERO = '0'.repeat(40);

function git(cwd, args, extraEnv = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      ...extraEnv,
    },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function makeFixtureRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pre-push-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  const logFile = join(dir, 'calls.log');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });

  // Fake npm and actionlint record every call without running real tools in fixture repos.
  const fakeNpm = join(binDir, 'npm');
  writeFileSync(fakeNpm, `#!/bin/sh\necho "npm $*" >> ${JSON.stringify(logFile)}\n`);
  chmodSync(fakeNpm, 0o755);

  const fakeActionlint = join(binDir, 'actionlint');
  writeFileSync(fakeActionlint, `#!/bin/sh\necho "actionlint $*" >> ${JSON.stringify(logFile)}\n`);
  chmodSync(fakeActionlint, 0o755);

  git(dir, ['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  writeFileSync(join(dir, 'index.ts'), 'export const x = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: init']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  return { dir, binDir, logFile, baseSha };
}

function runHook(dir, binDir, { args = [], input } = {}) {
  return spawnSync(HOOK, args, {
    cwd: dir,
    encoding: 'utf8',
    input,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  });
}

function calls(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
}

test('pre-push hook exists and is executable', () => {
  const mode = statSync(HOOK).mode;
  assert.ok((mode & 0o111) !== 0, '.githooks/pre-push must be executable');
});

test('pre-push skips lint, typecheck, and actionlint for docs-only commits', (t) => {
  const { dir, binDir, logFile, baseSha } = makeFixtureRepo(t);
  writeFileSync(join(dir, 'README.md'), 'updated docs\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'docs: update readme']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  const result = runHook(dir, binDir, { input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(logFile), []);
});

test('pre-push fails on trailing whitespace in committed diff', (t) => {
  const { dir, binDir, baseSha } = makeFixtureRepo(t);
  writeFileSync(join(dir, 'README.md'), 'bad whitespace   \n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'docs: trailing spaces']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  const result = runHook(dir, binDir, { input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n` });
  assert.notEqual(result.status, 0, 'git diff --check should fail on trailing whitespace');
  assert.match(`${result.stdout}${result.stderr}`, /trailing whitespace/i);
});

test('pre-push runs lint:slop and typecheck when a TypeScript file is deleted', (t) => {
  const { dir, binDir, logFile, baseSha } = makeFixtureRepo(t);
  git(dir, ['rm', 'index.ts']);
  git(dir, ['commit', '-m', 'refactor: remove index']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  const result = runHook(dir, binDir, { input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(logFile), ['npm run lint:slop', 'npm run typecheck']);
});

test('pre-push runs actionlint for workflow edits and works without origin/main', (t) => {
  const { dir, binDir, logFile } = makeFixtureRepo(t);
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  writeFileSync(join(dir, '.github/workflows/ci.yml'), 'name: CI\n');
  git(dir, ['add', '.github/workflows/ci.yml']);
  git(dir, ['commit', '-m', 'ci: add workflow']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  // New branch push (ZERO remote oid) on a repo with no origin/main still falls back to HEAD~1 instead of empty diff.
  const result = runHook(dir, binDir, { input: `refs/heads/main ${headSha} refs/heads/main ${ZERO}\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(logFile), ['actionlint']);
});

test('pre-push exits cleanly on pure remote branch deletion', (t) => {
  const { dir, binDir, logFile, baseSha } = makeFixtureRepo(t);
  const result = runHook(dir, binDir, { input: `(delete) ${ZERO} refs/heads/old ${baseSha}\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(logFile), []);
});

test('pre-push runs lint:slop on Python-only commits', (t) => {
  const { dir, binDir, logFile, baseSha } = makeFixtureRepo(t);
  writeFileSync(join(dir, 'helper.py'), 'print("ok")\n');
  git(dir, ['add', 'helper.py']);
  git(dir, ['commit', '-m', 'feat: add python helper']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  const result = runHook(dir, binDir, { input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(logFile), ['npm run lint:slop']);
});

test('pre-push classifies the old path when a TypeScript file is renamed to markdown', (t) => {
  const { dir, binDir, logFile, baseSha } = makeFixtureRepo(t);
  git(dir, ['mv', 'index.ts', 'notes.md']);
  git(dir, ['commit', '-m', 'refactor: rename ts to md']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);

  const result = runHook(dir, binDir, { input: `refs/heads/main ${headSha} refs/heads/main ${baseSha}\n` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls(logFile), ['npm run lint:slop', 'npm run typecheck']);
});
