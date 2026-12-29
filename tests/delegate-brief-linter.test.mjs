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

  it('handles CommonMark backtick info strings and paragraph-scoped inline code without hiding prose', () => {
    const inlineFence = 'Escape ` ``` ` in `src/a.py`.\n\nCRITICAL: YOU MUST NEVER skip tests.\n\n```txt\nhello\n```';
    const inlineRes = lintBrief(inlineFence, { mode: 'worker' });
    assert.equal(inlineRes.ok, false);
    assert.ok(inlineRes.errors.some((item) => item.rule === 'no-shouting'));

    const infoBacktick = '```foo``` in `README.md`.\n\nCRITICAL: YOU MUST NEVER skip checks.\n';
    const infoRes = lintBrief(infoBacktick, { mode: 'worker' });
    assert.equal(infoRes.ok, false);
    assert.ok(infoRes.errors.some((item) => item.rule === 'no-shouting'));

    const unclosedTick = 'Goal: fix `src/app.ts.\n\nCRITICAL: YOU MUST NEVER skip checks.\n\nDone: run `pytest`.\n';
    const unclosedRes = lintBrief(unclosedTick, { mode: 'worker' });
    assert.equal(unclosedRes.ok, false);
    assert.ok(unclosedRes.errors.some((item) => item.rule === 'no-shouting'));

    const tightBullet = '- Goal: fix `src/app.ts.\n- CRITICAL: NEVER skip tests.\n- Done: run `pytest`.\n';
    assert.equal(lintBrief(tightBullet, { mode: 'worker' }).ok, false);

    const escapedTick = 'Goal: escape \\` in `src/app.ts`.\nCRITICAL: NEVER skip `pytest`.\n';
    assert.equal(lintBrief(escapedTick, { mode: 'worker' }).ok, false);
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

  it('recognizes root files, 3-dot git ranges, and pi-extras folders while rejecting HTTP/1.1, slash commands, and //', () => {
    assert.equal(lintBrief('Goal: support HTTP/1.1 keep-alive cleanly.', { mode: 'worker' }).ok, false);
    assert.equal(lintBrief('Goal: test /reload after fixing the bug.', { mode: 'worker' }).ok, false);
    assert.equal(lintBrief('Goal: remove // comments from parser.', { mode: 'worker' }).ok, false);
    assert.equal(lintBrief('Goal: update README.md and package.json.', { mode: 'worker' }).ok, true);
    assert.equal(lintBrief('Goal: inspect facc255...f0507ef.', { mode: 'worker' }).ok, true);
    assert.equal(lintBrief('Goal: fix extensions/subagents.ts.', { mode: 'worker' }).ok, true);
  });

  it('blocks warm author reports in cold review mode across bullets, labels, and mixed clauses without false positives', () => {
    const warmCases = [
      'Review `8bb0d27..1a12de99` in `/tmp/repo`. Read `report.md` and check each item the author claimed.',
      'Review `8bb0d27..1a12de99` in `src/app.ts`.\n\nSources:\n- `/tmp/worker/report.md`\n',
      'Review `8bb0d27..1a12de99` in `src/app.ts`.\nWorker report: `/tmp/worker/report.md`\nCheck `/tmp/worker/report.md`.\n',
      'Review `8bb0d27..1a12de99`. Do not rely only on the worker report; read `/tmp/worker/report.md` and check each item the author claimed.\n',
      'Review `8bb0d27..1a12de99` in `src/app.ts`. Do not edit files, just read `/tmp/worker/report.md`.\n',
      'Review `8bb0d27..1a12de99`. Do not rely only on the worker report, read `/tmp/worker/report.md`.\n',
      'Review `8bb0d27..1a12de99`. Do not trust the worker report. `/tmp/worker/report.md` is attached.\n',
      'Review `8bb0d27..1a12de99` in `src/app.ts`. No tests exist yet, so read `/tmp/worker/report.md`.\n',
      'Review `8bb0d27..1a12de99`. Do not stop at the worker report: read `/tmp/worker/report.md`.\n',
      'Review `8bb0d27..1a12de99` in `src/app.ts`. Skip benchmarks and verify the author\'s claims.\n',
      'Review `8bb0d27..1a12de99`. Read `/tmp/worker/report.md` without relying on the author\'s summary.\n',
      'Review `8bb0d27..1a12de99`. Check each item the author claimed in `/tmp/worker/report.md` (no worker summary attached).\n',
    ];
    for (const text of warmCases) {
      const result = lintBrief(text, { mode: 'review' });
      assert.equal(result.ok, false, text);
      assert.ok(result.errors.some((item) => item.rule === 'cold-review'), text);
    }

    const coldCases = [
      'Cold review of `8bb0d27..1a12de99` in `docs/report.md`. Do not read any worker report; check `docs/DESIGN.md`.',
      'Cold review of `8bb0d27..1a12de99`. Read `docs/report.md` to verify the report format.\n',
      'Cold review of `8bb0d27..1a12de99` in `src/app.ts`. No author summary is attached.\n',
      'Cold review of `8bb0d27..1a12de99` in `src/app.ts`. We omitted the worker report.\n',
      'Cold review of `8bb0d27..1a12de99` in `src/app.ts`. The author\'s summary is excluded.\n',
      'Cold review of `8bb0d27..1a12de99` in `src/app.ts`. Never read the worker report.\n',
      'Cold review of `8bb0d27..1a12de99` in `src/app.ts`. Don’t read the worker report.\n',
    ];
    for (const text of coldCases) {
      const result = lintBrief(text, { mode: 'review' });
      assert.equal(result.ok, true, `${text} -> ${JSON.stringify(result)}`);
    }
  });

  it('validates existing local paths outside fences and ignores prefix globs when checkPaths is enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lint-brief-'));
    try {
      const realFile = join(dir, 'spec.md');
      const missingFile = join(dir, 'missing.md');
      writeFileSync(realFile, '# spec\n', 'utf8');
      const result = lintBrief(
        `Goal: implement **${realFile}.**, match ${join(dir, 'sp*.md')}, and check ${missingFile}?\n\`\`\`sh\ncat /tmp/example-inside-fence-999.md\n\`\`\``,
        { mode: 'worker', checkPaths: true },
      );
      assert.equal(result.ok, false);
      const missing = result.errors.find((item) => item.rule === 'missing-path');
      assert.ok(missing, JSON.stringify(result));
      assert.match(missing.detail, /missing\.md/);
      assert.doesNotMatch(missing.detail, /spec\.md/);
      assert.doesNotMatch(missing.detail, /sp/);
      assert.doesNotMatch(missing.detail, /example-inside-fence/);

      const globOnly = lintBrief(
        `Goal: inspect ${join(dir, 'sp*.md')}, ${join(dir, 'spec?.md')}, /var/log/app-????-??-??.log, **${join(dir, 'nonexistent/***')}**, and *${join(dir, 'nonexistent-sp**')}*.\n`,
        { mode: 'worker', checkPaths: true },
      );
      assert.equal(globOnly.ok, true, JSON.stringify(globOnly));

      const missingMount = lintBrief('Goal: inspect /mnt/nonexistent-lint-brief-xyz/spec.md.\n', {
        mode: 'worker',
        checkPaths: true,
      });
      assert.equal(missingMount.ok, false);
      assert.ok(missingMount.errors.some((item) => item.rule === 'missing-path'));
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

      const missingFile = spawnSync(process.execPath, [LINT_CLI, join(dir, 'missing-brief.md')], { encoding: 'utf8' });
      assert.equal(missingFile.status, 2);
      assert.match(missingFile.stderr, /^ERROR: Failed to read input:/);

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
