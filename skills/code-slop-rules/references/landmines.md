# Landmines and this catalog

[Landmines](https://github.com/interfere-inc/landmines) (`@interfere/landmines` 0.4.0, MIT,
Interfere, Inc.) is an Oxlint plugin with 34 rules. Its rules stop the tricks that agents
use to pass tests: mocks, sleeps, retries, raised timeouts. Landmines reads JavaScript and
TypeScript only. This page compares its rules with this catalog, rule by rule.

The catalog rules with a `source: landmines/...` field are new implementations of a
Landmines idea as ast-grep rules. No Landmines code is in this skill.

## Measurement

- Date: 2026-11-30. Landmines 0.4.0 with Oxlint 1.81.0, all 34 rules on.
- Code: the git HEAD of five repositories (TypeScript, Python, Rust and shell).
- A true positive (TP) is a site that is the defect that the rule message names. For a
  sleep, the sleep stands in for an event that the code can wait for. A sleep is a false
  positive when time is the subject: a deadline test, a file time stamp, a slow fake, a
  pace for a screen recording.
- Each site of each imported rule was read by hand (158 sites).

## Imported rules

| Catalog rule | From | Sites | TP | Notes |
| --- | --- | --- | --- | --- |
| `ts-elapsed-time-bound` | `no-elapsed-time-bound` | 40 | 40 (100%) | Landmines finds 2 of these: it reads `expect(...)` only, not `assert.ok(...)`. 11 sites have a bound of 1 s or less. |
| `py-elapsed-time-bound` | `no-elapsed-time-bound` | 19 | 19 (100%) | 5 sites have a bound of 1 s or less. |
| `rs-elapsed-time-bound` | `no-elapsed-time-bound` | 31 | 29 (94%) | The 2 false sites compare a sample count and a simulated clock. Three fix commits removed sites: each put an exact check in place of a wall-clock bound. |
| `py-sleep-wait` | `no-fixed-sleep` | 28 | 25 (89%) | The 3 false sites are slow fakes that widen a race, and a wait for an absent event. |
| `sh-sleep-wait` | `no-fixed-sleep` | 31 | 23 (74%) | Precision medium: 8 sites pace a recording or hold a state on purpose. |
| `ts-playwright-timed-wait` | `no-fixed-sleep` | 6 | 6 (100%) | `waitForTimeout` and `"networkidle"`. Playwright's documentation discourages both. |
| `ts-test-retry-timeout` | `no-flake-masking` | 3 | 3 (100%) | Vitest raises only. Node's test runner has no default timeout, so `{ timeout }` there is a cap. |

## All Landmines rules

Languages: TS is TypeScript and JavaScript, Py is Python, Rs is Rust, Sh is shell.
Landmines hits are for the three repositories with TypeScript or JavaScript.

| Landmines rule | What it catches | Landmines hits | Catalog equivalent (languages) | Decision |
| --- | --- | --- | --- | --- |
| `no-fixed-sleep` | Fixed sleeps in tests | 263 | `ts-sleep-wait` (TS), `py-sleep-wait` (Py), `sh-sleep-wait` (Sh), `ts-playwright-timed-wait` (TS) | Imported for Py, Sh, Playwright. Rust: not imported, 24 of 47 TP (51%). |
| `no-elapsed-time-bound` | `expect(Date.now() - t).toBeLessThan(n)` | 2 | `ts-`, `py-`, `rs-elapsed-time-bound` (TS, Py, Rs) | Imported |
| `no-flake-masking` | Test retries and raised timeouts | 346 | `ts-test-retry-timeout` (TS) | Imported narrow: 343 of 346 Landmines hits are node:test `{ timeout }` caps. Python `pytest.mark.flaky`: 0 sites, not imported. |
| `no-silent-catch` | `void p.catch(() => {})` | 23 | `ts-promise-catch-noop` (TS), `py-except-pass` (Py) | Covered: the catalog rule finds all 23 and 93 more. |
| `no-conditional-expect` | An assertion behind `if`, `?:` or `catch` | 0 | none | Not imported: 0 hits, because Landmines reads `expect` only. An `assert` port found 148 TS and 32 Py sites; about 5 of 16 TS and 1 of 14 Py can skip in silence. The others branch on a test parameter or check an implication in a property test. |
| `no-test-doubles` | Mocks, stubbed globals, fake bindings | 155 | none | Not imported. A port for globals (66 sites) finds only boundary fakes (provider network, DOM, TTY). A `monkeypatch.setattr` port: 19 of 30 TP (63%). Syntax cannot tell a boundary fake from a fake of the code under test. |
| `no-unsignaled-poll` | A loop to a clock deadline in a test | 15 | none | Not imported: the catalog recommends a poll with a deadline over a sleep. Most sites wait for another process, which has no in-process signal. |
| `no-shared-signal` | A module-scope `AbortSignal.timeout` in a test | 0 | none | Not imported: 0 sites |
| `no-parameter-branch` | A branch on a `test.each` parameter | 0 | none | Not imported: 0 sites (the repositories use `for` loops, see `no-conditional-expect`) |
| `no-imported-mutation` | Writes to an imported module object in tests | 0 | none | Not imported: 0 sites in TS. Python `monkeypatch` of constants is the same idea; see `no-test-doubles`. |
| `no-cold-start-in-test` | A process or browser start in a test body | 570 | none | Not imported: these tests test processes. Node's test runner has no default timeout to measure the start. |
| `no-cold-import-in-test` | A dynamic `import()` in one test | 96 | none | Not imported: same reason |
| `no-stale-render-assertion` | A hook value read after a poll of other state | 0 | none | Not used here (React) |
| `strict-msw` | MSW without `onUnhandledRequest: "error"` | 0 | none | Not used here (MSW) |
| `no-project-max-workers` | `maxWorkers` in a Vitest project | 0 | none | Not used here |
| `no-self-container-query` | A Tailwind container query on its own container | 0 | none | Not used here (Tailwind) |
| `no-styling-class-assertion` | Tailwind class assertions in browser tests | 0 | none | Not used here |
| `no-clipboard-read-text` | `navigator.clipboard.readText()` in browser tests | 0 | none | Not used here |
| `declared-test-inputs` | Test inputs that Turbo does not know | 0 | none | Not used here (Turbo) |
| `max-file-lines`, `max-exports-per-module`, `max-files-per-directory`, `no-prefix-cluster` | Size and layout limits | 32, 230, 7, 41 | none | Not imported: size, not slop. The `untangle-codebase` skill covers structure. |
| `padding-between-statements`, `no-explicit-return-types` | Style | 68176, 4460 | none | Not imported: style choices that the formatter and the owner set |
| `no-inline-hex-encoding` | A per-byte hex loop | 3 | none | Not imported: 3 sites, style |
| `no-comments` | Prose comments | 8788 | `ts-for-now-comment`, `ts-todo-comment`, `py-*` (TS, Py) | Not imported: these repositories keep "why" comments on purpose. The catalog finds only the "for now" and TODO kinds. |
| `colocated-tests`, `test-file-names`, `test-dir-only-cross-functional` | Test file names and places | 0, 548, 416 | none | Not imported: repository policy, not slop |
| `no-scripts-directory`, `no-github-scripts`, `package-scripts`, `package-exports` | Scripts and package fields | 113, 0, 1, 0 | none | Not imported: repository policy |

## What this page does not show

- The Landmines hits are counts only. Only the rules in the first table and the rejected
  ports were read site by site.
- Landmines' type and scope analysis (same-file sleep helpers, test bindings) is more exact
  than ast-grep. The catalog counts a sleep helper once, at its definition, not at each call.
