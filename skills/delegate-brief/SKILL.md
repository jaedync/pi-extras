---
name: delegate-brief
description: Write goal-and-pointer briefs for worker agents and cold prompts for reviewers, and lint them mechanically before dispatch. Load before delegating, reload after compaction in long orchestrator sessions, or run /skill:delegate-brief.
---

# Delegate with goals and raw pointers

Frontier models plan, inspect code, and check their own work when you give them the real goal and original sources. They degrade when an orchestrator rewrites user intent into long rules, ALL-CAPS commands, or invented implementation recipes.

## What belongs in a worker brief

Target 150 to 250 prose words. Every sentence must tell the worker something it cannot infer from the codebase:

1. **Goal:** State what the user or project needs and what done looks like.
2. **Raw pointers:** Point to original sources instead of summarizing them: user messages, Postbox form IDs, design docs, PR numbers, commit ranges, and repo paths.
3. **Real boundaries (with scope, reason, and exception):** State only real constraints (owned paths, merge or push limits, shared hardware or disk limits) and why each limit exists.
4. **Verification finish line:** Name the concrete tests, gates, or live checks that confirm completion.

## What to cut

- **No shouted directives:** Remove ALL-CAPS words like `CRITICAL`, `NEVER`, `MUST`, `ONLY`, and `STRICTLY` outside code identifiers.
- **No invented method recipes:** Do not prescribe internal helper names, new filenames, or step-by-step code edits unless an existing wire format or public API requires them.
- **No derived steering files:** Do not paraphrase the user's intent into a new rulebook. Pass the raw path or ID so the worker reads the source directly.

## Start reviewers cold

A reviewer catches blind spots only when it starts without the author's framing:

- Pass only the goal or spec pointer, worktree path, git diff range, and scope boundaries.
- Omit the author's self-summary and pre-baked verification checklists (for delta reviews, pass only the prior review's concrete findings list and the new diff range).
- Require a concrete repro or code trace for any critical or high finding.

## Mechanical brief check

Run the bundled linter on every brief before sending it to a worker or reviewer (replace `<skill-dir>` with this skill's directory):

```sh
node <skill-dir>/scripts/lint-brief.mjs --mode worker path/to/brief.md
node <skill-dir>/scripts/lint-brief.mjs --mode review --strict --check-paths path/to/review-prompt.md
printf 'Goal: fix bug in src/app.ts.\n' | node <skill-dir>/scripts/lint-brief.mjs --mode worker
```

Flags:

- `--mode worker|review` (also `--mode=worker` or `--mode=review`): select worker or cold-review rules.
- `--strict`: exit `1` on warnings as well as errors.
- `--check-paths`: verify that referenced local input paths (absolute or `~/...`) exist on disk.

Exit codes: `0` pass, `1` lint failure, `2` invalid CLI usage.

## Compaction discipline

Orchestrator instructions drift after compaction and long multi-turn runs. Reload this skill after compaction before writing the next delegation brief or review prompt.
