import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { FileTurns } from '../../lib/kagi/turns.js';

const HOLD = { code: 'rate', id: '0123456789ab', until: Date.now() + 60_000, tries: 1 } as const;

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kagi-hold-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it.skipIf(process.platform === 'win32')('writes the hold through no file that was there before', () => {
  const dir = folder(); const other = join(folder(), 'other');
  writeFileSync(other, 'not ours');
  // The name that a draft had before: anyone could tell it from the process id.
  symlinkSync(other, join(dir, `hold.json.${process.pid}`));
  new FileTurns(dir).setHold(HOLD);
  expect(readFileSync(other, 'utf8')).toBe('not ours');
  expect(JSON.parse(readFileSync(join(dir, 'hold.json'), 'utf8'))).toEqual(HOLD);
  expect(statSync(join(dir, 'hold.json')).mode & 0o777).toBe(0o600);
});

it('leaves no draft when the hold cannot be put in place, and keeps it in memory', () => {
  const dir = folder();
  mkdirSync(join(dir, 'hold.json'));
  const turns = new FileTurns(dir);
  turns.setHold(HOLD);
  expect(readdirSync(dir)).toEqual(['hold.json']);
  expect(turns.hold()).toEqual(HOLD);
});
