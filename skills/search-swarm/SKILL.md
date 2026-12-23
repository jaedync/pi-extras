---
name: search-swarm
description: Run diverse, verifier-gated swarm search to escape local minima on hard optimization, architecture or multi-slice audit tasks. Enforces a 3-way Fork-or-Single gate, a locked mechanical verifier, forced diversity across mechanisms and models, a condensed attempt ledger and a 2-round stop rule. Use for hard targets with hidden search space or when the user runs /skill:search-swarm; do not use for linear, well-specified single-path edits.
---

# Search swarm

A swarm helps only when it scales search and adds real entropy, and when a hard external verifier selects the winner. Running identical copies of one prompt on one model wastes tokens and repeats the same blind spots.

This skill works with `pi-extras` `swarm` without weakening its trust root:

- **Inner layer (`swarm` tool):** plans orthogonal hypotheses, runs isolated worktree writers (`readOnly: false, isolation: "worktree"`, which have `edit` and `write` and no `shell`), or runs read-only sliced explorers and heterogeneous `vote({ voters })`. Swarm scripts have no `fs` or `shell`.
- **Outer layer (main session):** locks the mechanical verifier before launch, runs the verifier command inside each returned worktree, records every candidate in a condensed `attempts.tsv` ledger, merges only the verified winner, removes losing worktrees, and feeds `args.attempts` and `args.forbidden` into Wave 2.

Use the copy-ready swarm script in `references/compete-template.js` for competitive search waves.

## 1. Fork-or-Single decision gate

Classify the task into one of three modes before you start any worker. State the chosen mode and the reason in two lines.

1. **Single worker (stop here; do not swarm):** use one agent when the implementation path is clear, the task is a single bug fix with a known repro, the change is config, docs or CLI plumbing, or no objective external verifier exists.
2. **Disjoint fan-out (`swarm` read-only `pipeline`/`parallel` + heterogeneous `vote`):** use read-only swarms for broad audits, multi-family checks, surveys, or specs where slicing prevents blind spots.
3. **Competitive trajectory search (`swarm` worktree writers + outer mechanical verifier):** use 2 to 3 isolated worktree candidates competing against one fixed verifier when a single trajectory risks a local minimum (kernel speedups, speculative drafters, scheduling or routing heuristics, or contested designs).

## 2. Lock the verifier before searching

Before you launch Wave 1, write down these four items:

1. **Exact shell verifier command:** one deterministic, reproducible command that returns exit code 0 on pass and prints a parseable score.
2. **Hard correctness floor:** the gates that every candidate must pass (unit and integration tests, ASan, UBSan or TSan, parity or exactness checks, register spill caps, lint). A candidate that fails any hard gate is discarded, even if its headline metric wins.
3. **Target metric and wave cap:** the exact number that finishes the search and the maximum number of waves.
4. **Local-minimum stop rule:** stop when the target passes, when the wave cap ends, or when 2 consecutive rounds gain less than 2 percent over the best verified score. At that point, pivot to a different mechanism family or conclude with measured evidence.

If no mechanical verifier exists, build a small deterministic harness first, or downgrade to Mode 2 (read-only disjoint exploration plus heterogeneous `vote({ voters })`).

## 3. Enforce the forced diversity contract

Never run N identical prompts on one model. Every candidate in a wave must differ from every other candidate on at least two orthogonal axes:

1. **Mechanism exclusion:** assign each candidate one distinct mechanism and explicitly forbid it from using the other candidates' mechanisms or any killed mechanism from `attempts.tsv`.
2. **Model diversity:** assign distinct models from `swarm.models` across candidates and across `vote({ voters: [{ angle, model }] })`.
3. **Context or data slicing (for exploration and audits):** give each read-only explorer a disjoint set of files, subsystems, or profiler hotspots.

## 4. Maintain the condensed attempt ledger

Keep two lightweight files outside git commits (for example `~/.cache/<slug>/attempts.tsv` and `~/.cache/<slug>/attempts.md`, or a scratch path).

Use these exact tab-separated columns in `attempts.tsv`:

```tsv
wave	candidate	model	mechanism	score	hard_gates	verdict	why
```

- Append one factual row for every candidate in every wave (`kept`, `discarded`, or `failed`), including losers.
- Write measured numbers and the concrete failure or win reason. Omit filler prose.
- Keep optional short diagnostic notes (profiler hotspots, failed invariants, spill counts) in `attempts.md`.
- Pass the condensed `attempts.tsv` table into Wave `k+1` via `args.attempts` and pass every killed mechanism via `args.forbidden`. Require each new hypothesis to avoid every failed mechanism and target the largest remaining bottleneck.

## 5. Execute the two-layer wave loop

### Inner layer: run one wave in `swarm`

Use `references/compete-template.js` (or adapt it for your repository):

1. **`phase("plan")` (optional when hypotheses are not set):** ask one planner agent for 2 to 3 mutually exclusive mechanisms given `args.goal`, `args.baseline`, `args.attempts`, and `args.forbidden`.
2. **`phase("implement")`:** run `parallel` writers with `{ readOnly: false, isolation: "worktree", model, schema, label }`. Give each writer its assigned mechanism, the exact mechanisms it must not use, the locked verifier command, and the hard gates. Never pass `shell: true` to a writer.
3. **`phase("screen")` (optional, enabled by default):** run heterogeneous `vote(3, ..., { voters })` with distinct angles and models to catch contract or exclusion violations before expensive verification.

### Outer layer: verify and select in main

When the `swarm` report returns the candidates and their worktree paths:

1. Run the locked mechanical verifier command in each candidate's worktree.
2. Append every candidate's measured score, hard gate status, verdict, and reason to `attempts.tsv`.
3. Discard every candidate that fails any hard gate, regardless of its headline score.
4. Apply only the best verified candidate (using the `Apply:` command from the swarm report) when it beats the baseline and passes all hard gates. Remove every losing worktree and branch.
5. Check the stop rule:
   - If the target metric passed, run the full verification suite on the merged branch and report the full `attempts.tsv` receipt table.
   - If below target and within the wave cap, check the gain over the previous best score. After 2 consecutive rounds under 2 percent gain, stop polishing that family and pivot or conclude.
   - Otherwise, launch Wave `k+1` with the updated `args.attempts` and `args.forbidden`.

## Traps

- Running a swarm on a linear, well-specified task that one agent finishes faster.
- Running identical prompts on one model and calling the result exploration.
- Letting a candidate win on a headline benchmark after it breaks a correctness gate.
- Dropping losing candidates from `attempts.tsv`, which lets Wave 2 repeat dead ends.
- Weakening `swarm`'s trust root by adding shell execution inside scripts or writers instead of verifying worktrees from the main session.
