---
name: search-swarm
description: Run diverse, verifier-gated swarm search with Stage 0 rare-context seeding from primary sources to escape local minima on hard optimization, architecture or multi-slice audit tasks. Enforces a 3-way Fork-or-Single gate, a locked mechanical verifier, forced diversity across mechanisms, models and primary sources, a condensed attempt ledger and a 2-round stop rule. Use for hard targets with hidden search space or when the user runs /skill:search-swarm; do not use for linear, well-specified single-path edits.
---

# Search swarm

A swarm helps only when it scales search, adds real entropy, and uses a hard external verifier to select the winner. Running identical copies of one prompt on one model wastes tokens and repeats the same blind spots. Models trained on the same web corpus converge on the same mid-tail heuristics and generic blog advice when given only a short prompt.

Stage 0 rare-context seeding breaks mid-tail convergence before Wave 1 begins, while keeping `pi-extras` `swarm`'s trust root intact:

- **Stage 0 layer (`references/seed-template.js`):** runs strictly read-only web scouts (`web: true`, `read: ["."]`, no write tools, no worktrees, no `shell`). Each scout gathers one disjoint seed packet from primary sources before implementation starts.
- **Inner layer (`references/compete-template.js`):** runs strictly offline (`web: false`, `read: ["."]`). It plans orthogonal hypotheses from `args.seeds` and runs isolated worktree writers (`readOnly: false, isolation: "worktree"`, with `edit` and `write`, no `shell`). It also runs read-only sliced explorers and heterogeneous `vote({ voters })`. Swarm scripts have no `fs` or `shell`.
- **Outer layer (main session):** passes Stage 0 `seeds` into Wave 1 via `args.seeds` (or per-candidate `seed` fields). It locks the mechanical verifier before launch and runs it inside each returned worktree. It logs every candidate in `attempts.tsv` and records seed notes in `attempts.md`. It merges only the verified winner, removes losing worktrees, and feeds `args.attempts` and `args.forbidden` into Wave 2.

Use the copy-ready swarm scripts in
[references/seed-template.js](references/seed-template.js) for Stage 0 seeding and
[references/compete-template.js](references/compete-template.js) for competitive search waves.

## 1. Fork-or-Single decision gate

Classify the task into one of three modes before you start any worker. State the chosen mode and the reason in two lines.

1. **Single worker (do not swarm):** use one agent for clear paths or single bug fixes with a repro. Stay single-worker for config, docs, CLI plumbing, or tasks without an objective external verifier.
2. **Disjoint fan-out (`swarm` read-only `pipeline`/`parallel` + heterogeneous `vote`):** use read-only swarms for broad audits, multi-family checks, surveys, or specs where slicing prevents blind spots.
3. **Competitive search (`swarm` writers + outer verifier):** use this mode when one trajectory risks a local minimum. Run 2 to 3 isolated worktree candidates against one fixed verifier. Good targets include kernel speedups, speculative drafters, scheduling heuristics, and contested designs.

## 2. Lock the verifier before searching

Before you launch Wave 1, write down these four items:

1. **Exact shell verifier command:** one deterministic, reproducible command that returns exit code 0 on pass and prints a parseable score.
2. **Hard correctness floor:** the mandatory gates every candidate must pass (tests, sanitizers, parity checks, register spill caps, lint). Discard any candidate that fails a hard gate, even if its headline metric wins.
3. **Target metric and wave cap:** the exact number that finishes the search and the maximum number of waves.
4. **Local-minimum stop rule:** stop when the target passes or the wave cap ends. Stop after 2 consecutive rounds gain less than 2 percent over the best verified score. At that point, pivot to a different mechanism family or conclude with measured evidence.

If no mechanical verifier exists, build a small deterministic harness first, or downgrade to Mode 2 (read-only disjoint exploration plus heterogeneous `vote({ voters })`).

## 3. Enforce the forced diversity contract

Never run N identical prompts on one model. Every candidate in a wave must differ from every other candidate on at least two orthogonal axes:

1. **Mechanism exclusion:** assign each candidate one distinct mechanism. Forbid it from using peer mechanisms or any killed mechanism from `attempts.tsv`.
2. **Model diversity:** assign distinct models from `swarm.models` across candidates and across `vote({ voters: [{ angle, model }] })`.
3. **Context or data slicing (for exploration and audits):** give each read-only explorer a disjoint set of files, subsystems, or profiler hotspots.
4. **Primary-source entropy seeding (Stage 0):** give each candidate one disjoint seed packet from primary sources instead of one generic summary. Ground each packet in manuals, errata, RFCs, academic PDFs, profiler traces, benchmarks, or archive threads.

## 4. Run Stage 0 rare-context entropy seeding

Run Stage 0 before Wave 1 when a short prompt would push every model toward generic blog patterns or standard heuristics. Stage 0 stays separate from writer waves so `references/seed-template.js` uses `web: true` in read-only mode while `references/compete-template.js` stays offline (`web: false`).

1. **Collect disjoint primary sources:** run [references/seed-template.js](references/seed-template.js) with `args.goal`, distinct `args.models`, and disjoint `args.lenses` (or the built-in lenses). Pass `args.avoid` to reject known mid-tail defaults and `args.localPaths` to include repository docs or traces.
2. **Use deep-archive search craft:** direct scouts to primary artifacts such as ISA and ABI manuals, hardware errata, RFCs, academic PDFs, profiler traces, benchmarks, and maintainer archives. Use narrow search operators, filetype filters (such as `filetype:pdf`), date ranges, and citation chaining. See `gwern.net/search` and `blog.clew.se/posts/secret-web` for primary-source search techniques.
3. **Screen seed packets:** keep `verify: true` (the default) so heterogeneous `vote(3, ..., { voters })` filters out uncited, duplicate, or mid-tail seeds. Stage 0 returns `{ goal, seeds, rejected }`.
4. **Hand seeds to Wave 1:** pass `seeds` from Stage 0 directly into [references/compete-template.js](references/compete-template.js) via `args.seeds`, or assign per-candidate `seed` fields on `args.candidates`. Each writer receives only its own seed packet.

**When to skip Stage 0:** skip Stage 0 in Mode 1 (Single worker). Also skip Stage 0 when local profiler traces, hardware specs, or repository documents already supply complete evidence. You can still pass those local primary-source excerpts directly in `args.seeds` or per-candidate `seed` fields.

## 5. Maintain the condensed attempt ledger

Keep two lightweight files outside git commits (for example `~/.cache/<slug>/attempts.tsv` and `~/.cache/<slug>/attempts.md`, or a scratch path).

Keep these exact 8 tab-separated columns in `attempts.tsv`:

```tsv
wave	candidate	model	mechanism	score	hard_gates	verdict	why
```

- Append one factual row for every candidate in every wave (`kept`, `discarded`, or `failed`), including losers.
- Write measured numbers and the concrete failure or win reason. Omit filler prose.
- Record Stage 0 seed tags, primary-source locators, rejected mid-tail paths, and short diagnostic notes (profiler hotspots, failed invariants, spill counts) in `attempts.md`. Keep `attempts.tsv` at 8 columns.
- Pass the condensed `attempts.tsv` table into Wave `k+1` via `args.attempts` and pass every killed mechanism via `args.forbidden`. Require each new hypothesis to avoid every failed mechanism and target the largest remaining bottleneck.

## 6. Execute the two-layer wave loop

### Stage 0 (optional): gather primary-source seeds in `swarm`

Run [references/seed-template.js](references/seed-template.js) (`web: true`, `read: ["."]`, read-only):

1. **`phase("scout")`:** run `parallel` read-only scouts on disjoint lenses and distinct models. Each scout returns primary-source citations, exact constraints, one concrete mechanism hint, and an explicit note to avoid mid-tail defaults.
2. **`phase("screen")` (enabled by default):** run heterogeneous `vote(3, ..., { voters })` to drop generic, uncited, or duplicate seeds.

### Inner layer: run one wave in `swarm`

Use [references/compete-template.js](references/compete-template.js) (`web: false`, `read: ["."]`) and pass Stage 0 `seeds` via `args.seeds` (optional):

1. **`phase("plan")` (optional when hypotheses are not set):** ask one planner agent for 2 to 3 mutually exclusive mechanisms given `args.goal`, `args.baseline`, `args.attempts`, `args.forbidden`, and optional `args.seeds`. The planner maps each candidate onto one distinct seed and does not blend seeds.
2. **`phase("implement")`:** run `parallel` writers with `{ readOnly: false, isolation: "worktree", model, schema, label }`. Give each writer its assigned mechanism, its own assigned primary-source seed (not peer seeds), and the excluded mechanisms. Include the locked verifier command and the hard gates. Never pass `shell: true` to a writer.
3. **`phase("screen")` (optional, enabled by default):** run heterogeneous `vote(3, ..., { voters })` with distinct angles and models to catch contract, seed, or exclusion violations before expensive verification.

### Outer layer: verify and select in main

When the `swarm` report returns the candidates and their worktree paths:

1. Run the locked mechanical verifier command in each candidate's worktree.
2. Append every candidate's measured score, hard gate status, verdict, and reason to `attempts.tsv`, and record seed tags and diagnostics in `attempts.md`.
3. Discard every candidate that fails any hard gate, regardless of its headline score.
4. Apply only the best verified candidate (using the `Apply:` command from the swarm report) when it beats the baseline and passes all hard gates. Remove every losing worktree and branch.
5. Check the stop rule:
   - If the target metric passed, run the full verification suite on the merged branch and report the full `attempts.tsv` receipt table.
   - If below target and within the wave cap, check the gain over the previous best score. After 2 consecutive rounds under 2 percent gain, stop polishing that family and pivot or conclude.
   - Otherwise, launch Wave `k+1` with the updated `args.attempts` and `args.forbidden`.

## Traps

- Running a swarm on a linear, well-specified task that one agent finishes faster.
- Running identical prompts on one model and calling the result exploration.
- Seeding every candidate with the same web summary or SEO blog post instead of disjoint primary sources.
- Letting a candidate win on a headline benchmark after it breaks a correctness gate.
- Dropping losing candidates from `attempts.tsv`, which lets Wave 2 repeat dead ends.
- Weakening `swarm`'s trust root by adding `web: true` or `shell: true` to writers instead of isolating Stage 0 scouts and outer verification.
