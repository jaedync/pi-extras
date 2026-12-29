import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { lintBrief, parseCli } from '../skills/delegate-brief/scripts/lint-brief.mjs';

const LINT_CLI = fileURLToPath(new URL('../skills/delegate-brief/scripts/lint-brief.mjs', import.meta.url));

describe('delegate-brief linter', () => {
  it('accepts a short goal-and-pointer worker brief and excludes bullet dashes from word count', () => {
    const brief = [
      '# Fix host-agent sync F1-F3',
      '',
      'Goal: fix the three live sync bugs in `src/kiln/agent/ledgers.py` and `src/kiln/hosts/service.py`.',
      '',
      'Sources:',
      '- `formal/host-agent-sync/README.md`',
      '- `formal/host-agent-sync/probes.py`',
      '',
      '---',
      '',
      'Done: `pytest` passes and `gitleaks` is clean.',
    ].join('\n');

    const result = lintBrief(brief, { mode: 'worker' });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.errors.length, 0);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.wordCount, 19);
  });

  it('flags shouted directives including ONLY and hyphenated shouts, while ignoring code and URLs', () => {
    const brief = [
      'HARD CONSTRAINTS: CRITICAL-fix, edit ONLY `README.md`, NEVER skip checks.',
      'See https://example.com/CRITICAL/spec.md for context.',
      'Escape ` ``` ` and ``CRITICAL`` in `src/a.py`.',
      '```txt',
      'CRITICAL NEVER MUST inside a fenced example is ignored',
      '```',
      'Acronyms like HTTP, API, BF16, FP32, CRC32C, and QAT stay allowed.',
    ].join('\n');

    const result = lintBrief(brief, { mode: 'worker' });
    assert.equal(result.ok, false);
    const shout = result.errors.find((item) => item.rule === 'no-shouting');
    assert.ok(shout, JSON.stringify(result));
    assert.match(shout.detail, /HARD CONSTRAINTS/);
    assert.doesNotMatch(shout.detail, /HARD CONSTRAINT(?!S)/);
    assert.match(shout.detail, /CRITICAL/);
    assert.match(shout.detail, /ONLY/);
    assert.match(shout.detail, /NEVER/);

    const safeInline = [
      'Escape ` ``` ` and ``CRITICAL`` in `src/a.py`.',
      'See https://example.com/CRITICAL/spec.md.',
      '```txt',
      'NEVER inside fence',
      '```',
    ].join('\n');
    const clean = lintBrief(safeInline, { mode: 'worker' });
    assert.equal(clean.ok, true, JSON.stringify(clean));
  });

  it('handles inline triple backticks before a later fence without hiding prose', () => {
    const text = 'Escape ` ``` ` in `src/a.py`.\n\nCRITICAL: YOU MUST NEVER skip tests.\n\n```txt\nhello\n```';
    const result = lintBrief(text, { mode: 'worker' });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((item) => item.rule === 'no-shouting'));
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

  it('recognizes root files, 3-dot git ranges, and pi-extras folders while rejecting HTTP/1.1', () => {
    assert.equal(lintBrief('Goal: support HTTP/1.1 keep-alive cleanly.', { mode: 'worker' }).ok, false);
    assert.equal(lintBrief('Goal: update README.md and package.json.', { mode: 'worker' }).ok, true);
    assert.equal(lintBrief('Goal: inspect facc255...f0507ef.', { mode: 'worker' }).ok, true);
    assert.equal(lintBrief('Goal: fix extensions/subagents.ts.', { mode: 'worker' }).ok, true);
  });

  it('blocks warm author reports in cold review mode without false-positiving on negative rules or docs', () => {
    const warm = lintBrief(
      'Review `8bb0d27..1a12de99` in `/home/jaedy/dev/repo`. Read `report.md` and check each item the author claimed.',
      { mode: 'review' },
    );
    assert.equal(warm.ok, false);
    assert.ok(warm.errors.some((item) => item.rule === 'cold-review'));

    const cold = lintBrief(
      'Cold review of `8bb0d27..1a12de99` in `docs/report.md`. Do not read any worker report; check `docs/DESIGN.md`.',
      { mode: 'review' },
    );
    assert.equal(cold.ok, true, JSON.stringify(cold));
  });

  it('validates existing local paths outside fences when checkPaths is enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lint-brief-'));
    try {
      const realFile = join(dir, 'spec.md');
      const missingFile = join(dir, 'missing.md');
      writeFileSync(realFile, '# spec\n', 'utf8');
      const result = lintBrief(
        `Goal: implement **${realFile}** and check ${missingFile}?\n\`\`\`sh\ncat /tmp/example-inside-fence-999.md\n\`\`\``,
        { mode: 'worker', checkPaths: true },
      );
      assert.equal(result.ok, false);
      const missing = result.errors.find((item) => item.rule === 'missing-path');
      assert.ok(missing, JSON.stringify(result));
      assert.match(missing.detail, /missing\.md/);
      assert.doesNotMatch(missing.detail, /example-inside-fence/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs CLI over files, stdin, symlinks, strict mode, multi-file, and rejects bad flags', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lint-brief-cli-'));
    try {
      const goodFile = join(dir, 'good.md');
      const badFile = join(dir, 'bad.md');
      const linkCli = join(dir, 'lint-link.mjs');
      writeFileSync(goodFile, 'Goal: update `README.md`.\n', 'utf8');
      writeFileSync(badFile, 'Goal: fix parser.\n', 'utf8');
      symlinkSync(LINT_CLI, linkCli);

      const viaLink = spawnSync(process.execPath, [linkCli, '--mode=worker', badFile], { encoding: 'utf8' });
      assert.equal(viaLink.status, 1);
      assert.match(viaLink.stderr, /FAIL \[missing-raw-pointers\]/);

      const multi = spawnSync(process.execPath, [LINT_CLI, badFile, goodFile], { encoding: 'utf8' });
      assert.equal(multi.status, 1);
      assert.match(multi.stderr, /bad\.md: FAIL \[missing-raw-pointers\]/);
      assert.match(multi.stdout, /good\.md: PASS/);

      const badMode = spawnSync(process.execPath, [LINT_CLI, '--mode', 'reviewer'], {
        input: 'Goal: update `README.md`.\n',
        encoding: 'utf8',
      });
      assert.equal(badMode.status, 2);
      assert.match(badMode.stderr, /Invalid --mode value/);

      const missingModeVal = spawnSync(process.execPath, [LINT_CLI, '--mode', '--check-paths'], {
        input: 'Goal: update `README.md`.\n',
        encoding: 'utf8',
      });
      assert.equal(missingModeVal.status, 2);
      assert.match(missingModeVal.stderr, /Missing value for --mode/);

      const warnOnly = `Goal: update \`src/main.rs\`.\n\n${Array.from({ length: 320 }, (_, i) => `item${i}`).join(' ')}\n`;
      const nonStrict = spawnSync(process.execPath, [LINT_CLI, '--mode=worker'], { input: warnOnly, encoding: 'utf8' });
      assert.equal(nonStrict.status, 0);
      const strict = spawnSync(process.execPath, [LINT_CLI, '--strict'], { input: warnOnly, encoding: 'utf8' });
      assert.equal(strict.status, 1);
      assert.match(strict.stderr, /WARN \[brief-length\]/);

      assert.deepEqual(parseCli(['--mode=review', '--strict', goodFile]), {
        help: false,
        mode: 'review',
        checkPaths: false,
        strict: true,
        files: [goodFile],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
