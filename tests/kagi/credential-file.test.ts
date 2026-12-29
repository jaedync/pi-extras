import { spawnSync } from 'node:child_process';
import { closeSync, constants, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { readCredential } from '../../lib/kagi/credential.js';

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagi-credential-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('reads a regular token file', async () => {
  const file = join(folder(), 'token');
  writeFileSync(file, 'synthetic-token\n', { mode: 0o600 });
  expect(await readCredential(undefined, file)).toBe('synthetic-token');
});

it.skipIf(process.platform === 'win32')('refuses a pipe at once and does not wait for its writer', async () => {
  const pipe = join(folder(), 'token');
  expect(spawnSync('mkfifo', [pipe]).status).toBe(0);
  // Lets go of an open that waits, so a failure here does not keep the worker from ending.
  onTestFinished(() => closeSync(openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK)));
  await expect(readCredential(undefined, pipe)).rejects.toThrow('credential');
}, 3_000);

it.skipIf(process.platform === 'win32')('does not follow a link in the place of the token file', async () => {
  const dir = folder();
  writeFileSync(join(dir, 'real'), 'synthetic-token', { mode: 0o600 });
  symlinkSync(join(dir, 'real'), join(dir, 'token'));
  await expect(readCredential(undefined, join(dir, 'token'))).rejects.toThrow('credential');
});
