import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lintBrief } from '../skills/delegate-brief/scripts/lint-brief.mjs';

const LINT_CLI = fileURLToPath(new URL('../skills/delegate-brief/scripts/lint-brief.mjs', import.meta.url));

describe('delegate-brief linter', () => {
  it('accepts a short goal-and-pointer worker brief', () => {
    const brief = [
      '# Fix host-agent sync F1-F3',
      '',
      'Goal: fix the three live sync bugs in `src/kiln/agent/ledgers.py` and `src/kiln/hosts/service.py` so `probes.py` passes with `CHECK_PROMISES=1`.',
      '',
      'Sources:',
      '- `formal/host-agent-sync/README.md`',
      '- `formal/host-agent-sync/probes.py`',
      '',
      'Boundaries:',
      '- Stay inside `src/kiln/` and `tests/`; do not push or deploy because the owner reviews merges first.',
      '',
      'Done: `pytest` passes, `fv.mjs drift` reports all suites in sync, and `gitleaks` is clean.',
    ].join('\n');

    const result = lintBrief(brief, { mode: 'worker' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);
  });

  it('flags shouted directives outside code spans and fences', () => {
    const brief = [
      'CRITICAL: YOU MUST NEVER edit `README.md`.',
      'STRICTLY READ-ONLY on `tools/spec_train/dct.py`.',
      '```txt',
      'CRITICAL NEVER MUST inside a fenced example is ignored',
      '```',
      'Backticks like `CRITICAL` and technical acronyms like HTTP, API, BF16, FP32, CRC32C, and QAT stay allowed.',
    ].join('\n');

    const result = lintBrief(brief, { mode: 'worker' });
    assert.equal(result.ok, false);
    const shout = result.errors.find((item) => item.rule === 'no-shouting');
    assert.ok(shout, JSON.stringify(result));
    assert.match(shout.detail, /CRITICAL/);
    assert.match(shout.detail, /NEVER/);
    assert.match(shout.detail, /STRICTLY READ-ONLY/);
  });

  it('flags bloated briefs over 500 prose words and warns over 300 prose words', () => {
    const filler = Array.from({ length: 340 }, (_, i) => `word${i}`).join(' ');
    const warnResult = lintBrief(`Goal: fix \`src/app.py\`.\n\n${filler}`, { mode: 'worker' });
    assert.equal(warnResult.ok, true);
    assert.ok(warnResult.warnings.some((item) => item.rule === 'brief-length'));

    const tooLong = Array.from({ length: 540 }, (_, i) => `word${i}`).join(' ');
    const failResult = lintBrief(`Goal: fix \`src/app.py\`.\n\n${tooLong}`, { mode: 'worker' });
    assert.equal(failResult.ok, false);
    assert.ok(failResult.errors.some((item) => item.rule === 'brief-length'));
  });

  it('flags long numbered step recipes', () => {
    const steps = Array.from({ length: 8 }, (_, i) => `${i + 1}. Edit step ${i + 1} in \`src/a.py\`.`).join('\n');
    const result = lintBrief(`Goal: fix \`src/a.py\`.\n\n${steps}`, { mode: 'worker' });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((item) => item.rule === 'no-step-recipe'));
  });

  it('requires at least one raw pointer to source code, doc, commit, URL, or Postbox ID', () => {
    const result = lintBrief('Goal: make the parser faster and cleaner and add unit tests.', { mode: 'worker' });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((item) => item.rule === 'missing-raw-pointers'));
  });

  it('blocks author report summaries in cold review mode', () => {
    const warmReview = [
      'Review `feat/pr3` (`8bb0d27..1a12de99`) in `/home/jaedy/dev/repo`.',
      'Read `/home/jaedy/.cache/worker/report.md` and check each item the author claimed.',
    ].join('\n');
    const warm = lintBrief(warmReview, { mode: 'review' });
    assert.equal(warm.ok, false);
    assert.ok(warm.errors.some((item) => item.rule === 'cold-review'));

    const coldReview = [
      'Cold review of `8bb0d27..1a12de99` in `tools/spec_train/`.',
      'User goal: verify the replay trainer against `docs/DESIGN.md` and find real bugs with repros.',
    ].join('\n');
    const cold = lintBrief(coldReview, { mode: 'review' });
    assert.equal(cold.ok, true, JSON.stringify(cold));
  });

  it('validates existing local paths when checkPaths is enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lint-brief-'));
    try {
      const realFile = join(dir, 'spec.md');
      const missingFile = join(dir, 'missing.md');
      writeFileSync(realFile, '# spec\n', 'utf8');
      const result = lintBrief(`Goal: implement ${realFile} and check ${missingFile}.`, {
        mode: 'worker',
        checkPaths: true,
      });
      assert.equal(result.ok, false);
      const missing = result.errors.find((item) => item.rule === 'missing-path');
      assert.ok(missing, JSON.stringify(result));
      assert.match(missing.detail, /missing\.md/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs as a CLI over stdin and files with strict mode exit codes', () => {
    const clean = spawnSync(process.execPath, [LINT_CLI, '--mode', 'review'], {
      input: 'Cold review of `8bb0d27..666e2ad7` in `tools/spec_train/`. Goal: find real bugs with repros.\n',
      encoding: 'utf8',
    });
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /^PASS \(review,/);

    const warnOnly = `Goal: update \`src/main.rs\`.\n\n${Array.from({ length: 320 }, (_, i) => `item${i}`).join(' ')}\n`;
    const nonStrict = spawnSync(process.execPath, [LINT_CLI], { input: warnOnly, encoding: 'utf8' });
    assert.equal(nonStrict.status, 0);
    const strict = spawnSync(process.execPath, [LINT_CLI, '--strict'], { input: warnOnly, encoding: 'utf8' });
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /WARN \[brief-length\]/);
  });
});
