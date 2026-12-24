# Rate-limit recovery: formal model

This folder holds a Quint model of the wait machines of Rate-limit Recovery,
the TLC results, a conformance replay against the real code, and live repro
scripts for ten findings. The model describes the code at commit `905ed64`
(`syncCommit` in `fv.json`), with the fixes of F1 to F5 and F7 to F10. The
fix of F11 is in the code too, but two model switches are outside the bounds.

The Pi line numbers in this record are those of Pi 1.4.0. The platform checks,
the repros and the replay ran on Pi 1.6.0 after the fixes landed.

F1 to F6 came from the code at commit `343e195`, F7 from `44c6b54`, F8 and F9
from `3080f8e`, and F10 and F11 from `7668cc4`. The section "Fixes"
gives, for each finding, the model change, the code change, and the repro
before and after. Each fix is a mutant check now: a check that removes the
fix from the model breaks an invariant.

## The promise

After a failed request (a quota limit, a short rate limit, or a local server
that does not answer), the controller:

1. Runs one wait at a time.
2. Resumes the run one time for each failure, and only for the failure of this
   session that nothing else carried on. It does not resume after the user
   started a new run, after another run took over, after a cancel or an Esc,
   or after a switch out of the limit's scope.
3. Stays within its attempt and wait budgets.
4. Leaves no wait and no `ready` flag that a later, unrelated run consumes.

A model switch during a short-rate-limit wait or a local idle wait ends the
wait and resumes with the new model: at once when Pi is idle, else when the
run or the `/tree` summary ends (F8). The code does this on purpose
(`controller.ts:159-165`, "Switching away from a limited model is a request to
go on with the new one now"). The model counts that resume as the one resume
of the failure.

**Harm when the promise breaks:** a run starts or a "continue the task" message
arrives when the user did not ask for it. The model then repeats or continues
work in a session where the task already went on.

## Why this target

The controller joins three wait machines (quota hibernation, the in-run
transient backoff, and the local idle wait). Each has its own `pending`,
`active` and `ready` state. About eight Pi events change them. The resume
decision ORs two `ready` flags. The local idle wait runs outside the run, so
other runs, reloads and forks can happen during it. Six `fix:` commits on these
files changed the order of these events (`e4c71a8`, `b96bac5`, `c9279cb`,
`69ac5c0`, `72d7077`, `47c2b3b`). Example tests check the orders that someone
wrote. TLC checks all of them within the bounds.

## The tool

Quint with TLC (`fv.mjs check`). The question is about the order of events in
async code, so a model checker of a state machine is the right tool. The
values are small (counts up to 4), so TLC has no state explosion.

## Properties

| Invariant | Statement |
|---|---|
| `oneWait` | At most one of the hibernation, the transient wait and the idle wait is active. |
| `resumeOwed` | Each resume (an `agent_before_settle` continue, or the idle wait's resume message) is for a failure that is still owed: no later request, new run, cancel, abort or fork came first. |
| `withinBudgets` | Hibernation attempts and wait time, and the short-rate-limit streak, stay within their limits. |
| `openEntryHasWait` | An open local-wait entry on the branch always has a live idle wait behind it. |
| `resumeStaysOnBranch` | A /tree does not move the leaf away under a run (F7, F8). In the model, only our resume can start a run during a /tree summary (see the bounds). |

The ghost variable `owed` holds "a failure of this session waits for its one
resume". A wait start sets it. A resume, a new request (`context`), a new run
that the user or another extension starts, a cancel, an Esc and a fork clear it.

## What the model covers

Each action is one synchronous segment of the code, with a file:line comment.

- `lib/rate-limit-recovery/controller.ts`: the `context`, `model_select`,
  `agent_settled`, `before_agent_start`, `session_start`, `session_tree` and
  `session_shutdown` handlers, `messageEnd`, `cancel`, `hibernate`,
  `turnEnd`, `beforeSettle`, the `cancel` command, `restoreIdleWait`,
  `closeStaleWait`.
- `lib/rate-limit-recovery/transient.ts`: `TransientBackoff` (`resume`, `reset`,
  `cancel`, `skip`, `messageEnd`, `turnEnd`, `handedToIdle`, `consumeReady`).
- `lib/rate-limit-recovery/idle-wait.ts`: `LocalIdleWait` (`start`, `restore`,
  `settled`, `closeStale`, `yieldToRun`, `cancel`, `skip`, `stop`, `run`,
  `resumeWhenIdle`, `untilIdle`, `readyToResume`)
  and its open and closed entries.
- `lib/rate-limit-recovery/wait.ts`: the cancel keys of `waitUI`.
- `lib/rate-limit-recovery/core.ts`: the attempt and budget refusals of `planWait`.
- `lib/rate-limit-recovery/local.ts`: only the end values of `waitUntilAnswering`.
- Pi 1.4.0: the run loop (`agent-loop.js`, `agent.js`), `AgentSession`
  (`_startRun`, `_handlePostAgentRun`, `_runBeforeSettleBoundary`,
  `sendCustomMessage`, `prompt`, `abort`, `reload`, `navigateTree`),
  `AgentSessionRuntime.fork`, `newSession` and `switchSession`, and the TUI's
  Esc, `/reload`, `/clone`, `/resume` and `/tree` handlers.

The error classification is not modeled. Each failed request picks one kind:
`ok`, `quota`, `cloud` (a short rate limit), `local` (a local server that does
not answer), or `other`.

### Source files covered

For a mutation-testing tool such as Stryker:

- `lib/rate-limit-recovery/controller.ts`
- `lib/rate-limit-recovery/transient.ts`
- `lib/rate-limit-recovery/idle-wait.ts`
- `lib/rate-limit-recovery/wait.ts`
- `lib/rate-limit-recovery/core.ts` (`planWait` only)
- `lib/rate-limit-recovery/local.ts` (`waitUntilAnswering` only)
- `extensions/rate-limit-recovery.ts`

## Bounds and what they leave out

Bounds: 3 model requests, 2 user prompts or extension messages, 1 model switch,
1 Esc or cancel command, 1 `/reload`, 1 `/clone`, and 2 navigations (a
return to the session through `session_start(resume)`, or a `/tree` while
idle). The two kinds share one counter. A `/tree` has no summary (`tree`, one
step) or a summary (`treeBegin`, then `treeEnd` or `treeAbort`). During a
summary the model allows a model switch, the cancel command and an Esc
(`treeAbort(true)`, which MAX_NAVS bounds). It allows no user prompt, other
message, reload, clone or return then. Pi refuses `/reload` during a summary.
A prompt or a shell job report is possible in Pi (see "Open points"). The model holds two branches for
`/tree`: the current one and one other. `faithful-wide` allows one
navigation only. Quota waits: at most 2 per
run (`maxRecoveries`) and a budget of 2 waits. Short-rate-limit streak: 2 waits.
The check `faithful-wide` uses 4 requests and 3 inputs. These are the bounds
of the record before the fixes. In the short `settling` gap (the run ended,
and Pi awaits the `agent_settled` handlers of extensions that load before
ours), the model allows the idle wait's poll and a model switch, and no
other input.

The model leaves out:

- Larger counts. A pass covers only these bounds.
- The rule `MAX_FAILURES_AFTER_ANSWER` (3 failures in a row while the server
  answers). It needs 4 local failures, more than 3 requests.
- The connection streak and the proxy streak of `TransientBackoff` (only the
  rate-limit streak is in the model), the hint from `Retry-After`, the outage
  clock and `localStreak`.
- ChatGPT plan limits (`plan-limit.ts`, `controller.ts:273-306`), which came
  after the first record. A plan limit takes the `quota` path, but
  `messageEnd` can first wait up to 5 s for a reading of the plan. The model
  has `messageEnd` as one step, so it does not cover an event during that
  wait. The code checks the session, the abort signal and the scope again after
  it (`controller.ts:319`, `:335`). With `planWaitBudget: "each"` (the default), a
  plan wait has its own time budget (`core.ts:77-79`), so `withinBudgets`
  covers the time budget only for the other limits. The attempt limit covers
  both.
- Virtual models and routed scopes (`inScope` is "the selected model is
  anthropic"), the transport guard, `cache_warming_decision`, the config
  commands `on` and `off`.
- Subagents, print mode, RPC mode: the model is an interactive TUI main session.
- The 48 h age limit after a reload: the model assumes that the entry is young
  enough. The 10 min limit after a return to the session is in the model
  (`leave(late)`).
- A restore that the config refuses (`localRetry` off, or not an interactive
  main session, `controller.ts:202`). The config is fixed in the model. The
  code closes the entry in that case too, and a test in
  `tests/rate-limit-resume-sdk.test.mts` checks it.
- A failure inside the wait UI or in `appendEntry`.
- Pi's one-at-a-time steering mode: the model lets one request take all
  queued messages. With one-at-a-time, extra messages go to later requests of
  the same run.
- A process restart (`pi --continue`) is `leave` (reason `startup` has the
  same code path as `resume`, `controller.ts:183`).
- `/fork` from an earlier message, and `/clone` while a run is active (the
  fork aborts the run first, `agent-session-runtime.js:102-105`). A `/fork`
  gives `session_start` with reason `fork`, as `/clone` does, so the F1 fix
  covers it in the code. No check or test covers it.
- The window in `_prepareRun` before `before_agent_start` (a compaction
  before the prompt, `agent-session.js:1424-1488`). The model makes the run
  start and our handler one step. See "Review (skill step 9)".
- Liveness. The model checks only safety.

## Results

`node skills/formal-verification/scripts/fv.mjs check formal/rate-limit-recovery --workers 1`

| Check | Expected | Result | States |
|---|---|---|---|
| faithful | pass | pass | 1599248 |
| faithful-wide | pass | pass | 5553920 |
| faithful-no-other-continue | pass | pass | 859144 |
| mutant-context-keeps-idle-wait | violates resumeOwed | violation of resumeOwed | 72436 |
| mutant-context-keeps-idle-wait-one-wait | violates oneWait | violation of oneWait | 10359 |
| mutant-context-keeps-idle-wait-no-steer | violates resumeOwed | violation of resumeOwed | 35559 |
| mutant-fork-keeps-stale-entry | violates resumeOwed | violation of resumeOwed | 19693 |
| mutant-fork-keeps-stale-entry-open-entry | violates openEntryHasWait | violation of openEntryHasWait | 5687 |
| mutant-late-return-keeps-stale-entry | violates resumeOwed | violation of resumeOwed | 19753 |
| mutant-no-tree-handler | violates resumeOwed | violation of resumeOwed | 10928 |
| mutant-tree-only-ends-wait | violates resumeOwed | violation of resumeOwed | 32769 |
| mutant-tree-closes-before-move | violates resumeOwed | violation of resumeOwed | 32780 |
| mutant-tree-keeps-idle-wait | violates resumeOwed | violation of resumeOwed | 10933 |
| mutant-idle-wait-ignores-busy | violates resumeStaysOnBranch | violation of resumeStaysOnBranch | 19775 |
| mutant-skip-ignores-busy | violates resumeStaysOnBranch | violation of resumeStaysOnBranch | 20136 |
| mutant-abort-keeps-answered-wait | violates resumeOwed | violation of resumeOwed | 11050 |
| mutant-resume-before-our-settle | violates resumeOwed | violation of resumeOwed | 5751 |
| survivor-user-run-keeps-idle-wait | pass | pass | 1562168 |
| survivor-carried-run-keeps-idle-wait | pass | pass | 1565072 |
| mutant-cancel-keeps-entry-open | violates openEntryHasWait | violation of openEntryHasWait | 5679 |
| mutant-ready-survives-new-run | violates resumeOwed | violation of resumeOwed | 30625 |
| survivor-context-keeps-ready | pass | pass | 1601568 |
| survivor-start-keeps-ready | pass | pass | 1600688 |
| survivor-message-end-keeps-ready | pass | pass | 1599248 |
| mutant-no-attempt-cap | violates withinBudgets | violation of withinBudgets | 208666 |
| mutant-no-wait-budget | violates withinBudgets | violation of withinBudgets | 290746 |
| mutant-no-streak-budget | violates withinBudgets | violation of withinBudgets | 291345 |
| survivor-transient-wait-ignores-abort | pass | pass | 1675352 |
| survivor-model-switch-keeps-hibernation | pass | pass | 1786812 |
| mutant-model-switch-resumes-out-of-scope | violates resumeOwed | violation of resumeOwed | 2695 |

The table is from the earlier branch `numbrone/fix-rate-limit-resume`, before
the fixes moved onto 0.54.0: all 30 checks ran there. The move changed only
comments of `recovery.qnt` and texts of `fv.json`, so the model text of each
check is the same. After the move, the first 18 rows of the table, from
`faithful` to `survivor-user-run-keeps-idle-wait`, ran again with the same
results and state counts. The last 12 rows, from
`survivor-carried-run-keeps-idle-wait` on, did not run again.

On the earlier branch, all 30 checks gave the expected result. In its full
run, 4 checks (`mutant-tree-keeps-idle-wait`, `survivor-user-run-keeps-idle-wait`,
`mutant-no-wait-budget`, `survivor-transient-wait-ignores-abort`) ended with
`error` after 9 to 13 s. The probable cause is the host: it was short of
memory, and each check asks for a 4 GB heap. Each one gave the expected
result when it ran again alone with `--only`, and the table shows those runs.
`faithful` is the code with the fixes:
all five properties hold within the bounds. It has more states than at
`3080f8e` (1599248, not 1053192) because of the new states `iAnsweredIn` and
`iNeedsSettle`, the phase `settling` with the step `ourSettled`, the
new ghost values of `idleEndedBy`, `treeAbort(byEsc)`, and the model switch
and cancel command during a summary. Only whether `iAnsweredIn` is "none"
changes behavior (the wait line is open or closed; `esc` and `treeAbort` read
it). Its other values only tell the witnesses where the answer or the switch
came. The ghosts change no behavior.

`mutant-user-run-keeps-idle-wait` and `mutant-carried-run-keeps-idle-wait`
broke `resumeOwed` at `3080f8e`. They pass now, so they are survivors (see
"Survivors"). Their old path was a run of another extension that kept the
wait, then a model switch that resumed into that run. The F8 fix defers that
resume, and the new run then ends the wait at `context` (F2 fix) or at its
aborted `agent_settled` (F9 fix).

## Fixes

The fixes went into the model first (the fix switches are `true` now), then
into the code. The mutant check of each fix sets its switch back, or puts back
the code before the fix, and breaks an invariant. Each repro is a regression
test in `tests/rate-limit-resume-sdk.test.mts`. Those tests failed (9 of 14)
before the code change of F1 to F5 and pass after it. The F7 test failed
before the F7 fix (1 of 16, the control passed) and passes after it. The F8
and F9 tests failed before their fix (2 of 20, the two controls passed) and
pass after it. The F10 test and the two unit tests of F10 and F11 failed
before their fix (the F10 repro exited 1, its two controls exited 0) and pass
after it.

| Bug | Model change | Code change | Mutant check |
|---|---|---|---|
| F1 | `clone`: `START_CLOSES_STALE_ENTRY` closes the copied open entry (`FORK_CLOSES_ENTRY` is gone: the one rule of F3 covers it) | `session_start` calls `closeStaleWait` when it does not restore a wait: the reasons `fork` and `new` (`controller.ts:182-185`) | `mutant-fork-keeps-stale-entry` (resumeOwed), `mutant-fork-keeps-stale-entry-open-entry` (openEntryHasWait) |
| F2 | `context`: `CONTEXT_ENDS_IDLE_WAIT` ends the idle wait and closes its entry | the `context` handler calls `this.idleWait.yieldToRun()` (`controller.ts:154`) | `mutant-context-keeps-idle-wait` (resumeOwed), `-one-wait` (oneWait), `-no-steer` (resumeOwed) |
| F3 | `leave(late)`: `START_CLOSES_STALE_ENTRY` closes the refused entry | the same `closeStaleWait` call, for a restore that the age limit or the config refuses (`controller.ts:201-213`, `:214-219`) | `mutant-late-return-keeps-stale-entry` (resumeOwed) |
| F4 | `tree`: `TREE_CLOSES_ON_ARRIVAL` ends the idle wait | a new `session_tree` handler calls `this.idleWait.cancel()` (`controller.ts:187-192`) | `mutant-no-tree-handler`, `mutant-tree-keeps-idle-wait` (resumeOwed) |
| F5 | `tree`: `TREE_CLOSES_ON_ARRIVAL` also closes an open entry that the new branch ends in | the `session_tree` handler then calls `closeStaleWait`; `LocalIdleWait.closeStale` writes a closed entry when no wait goes on and the last local-wait entry is open (`idle-wait.ts:140-150`) | `mutant-tree-only-ends-wait` (resumeOwed) |
| F6 | none: F6 is a wrong fix, kept as a mutant | none | `mutant-tree-closes-before-move` (resumeOwed) |
| F7 | `tree` split into `treeBegin`, `treeEnd` and `treeAbort` (a /tree with a summary); `idleWaitEnds` with `IDLE_WAIT_WAITS_FOR_IDLE` only marks the wait answered while a run or a summary goes on; new property `resumeStaysOnBranch` | `LocalIdleWait.run` calls `untilIdle`, which waits until `ctx.isIdle()` (`idle-wait.ts:228`, `:232-239`, `:246-262`) | `mutant-idle-wait-ignores-busy` (resumeStaysOnBranch) |
| F8 | `modelSelect` has no `not(treeBusy)` guard now; with `SKIP_WAITS_FOR_IDLE`, a switch while Pi is busy sets `iAnsweredIn` and changes nothing else, and a later `idleWaitEnds` sends the resume | `LocalIdleWait.skip` ends the server checks and, when `ctx.isIdle()` is false, resumes through `resumeWhenIdle` (`idle-wait.ts:173-181`, `:232-239`) | `mutant-skip-ignores-busy` (resumeStaysOnBranch) |
| F9 | new state `iAnsweredIn` (the wait line is closed); `esc` ends only a wait whose line is open; with `SETTLED_ABORT_ENDS_IDLE_WAIT`, `postRun` and `settleEnd` of an aborted run end the wait | a new `agent_settled` handler calls `this.idleWait.cancel()` when `event.aborted` (`controller.ts:146-149`) | `mutant-abort-keeps-answered-wait` (resumeOwed) |
| F10 | new phase `settling` (the run ended: Pi is idle, our `agent_settled` handler has not run) and action `ourSettled`; new state `iNeedsSettle`; with `WAIT_FOR_OUR_SETTLE`, a wait from a run does not resume, and a switch in it does not resume at once, before `ourSettled` | `LocalIdleWait.start(ctx, wait, true)` from the run marks the wait (`pendingSettle`, `idle-wait.ts:103-106`); the `agent_settled` handler calls `settled(aborted)` (`controller.ts:149`, `idle-wait.ts:124-128`); `readyToResume` needs the mark clear (`:276-279`), in `untilIdle` and in `skip()` | `mutant-resume-before-our-settle` (resumeOwed) |
| F11 | none: the bounds allow one model switch (`MAX_SELECTS = 1`) | a switch back to the waited-for model during a deferred resume aborts it and starts the server checks again (`idle-wait.ts:167-171`) | none; the unit test "a switch away and back to the waited-for model during a deferred resume checks the server again" |

All the closed entries that the fixes write have `end: "cancelled"`. Pi moves
the leaf before it emits `session_tree` (`agent-session.js:3381-3398`, the emit at `:3407-3413`), so
both closed entries of a `/tree` go to the new branch. A `/tree` back to the
failed branch arrives at its open entry and closes it there. That is why a
`session_before_tree` handler (F6) is not enough and the arrival close is.

Repros before (code at `343e195`) and after (this commit). The full output
of each run is in the script header and in "Findings".

| Command | Before | After |
|---|---|---|
| `repro-f1.mts` | `runsStartedOnTheirOwn: 1`, entries before reload `["open"]` (exit 1) | `runsStartedOnTheirOwn: 0`, entries `["open","closed"]` (exit 0) |
| `repro-f1.mts --no-clone` | 0 runs (exit 0) | 0 runs (exit 0) |
| `repro-f2.mts` | 3 model calls, `resumeMessages: 1`, `runsAfterTheTaskWentOn: 1` (exit 1) | 2 model calls, `resumeMessages: 0`, entries `["open","closed"]` (exit 0) |
| `repro-f2.mts --report` | the same as `repro-f2.mts` (exit 1) | the same as `repro-f2.mts` (exit 0) |
| `repro-f2.mts --no-steer` | `resumeMessages: 1`, the owed resume (exit 0) | `resumeMessages: 1`, the owed resume (exit 0) |
| `repro-f3.mts` | entries after the return `["open","open"]`, 1 run (exit 1) | entries `["open","open","closed"]`, 0 runs (exit 0) |
| `repro-f3.mts --soon` | the wait goes on, 0 runs (exit 0) | the wait goes on, 0 runs (exit 0) |
| `repro-f4.mts` | `runsStartedOnTheirOwn: 1` on a branch with no task (exit 1) | 0 runs; the new branch ends in the closed entry (exit 0) |
| `repro-f4.mts --no-nav` | 1 run, the owed resume (exit 0) | 1 run, the owed resume (exit 0) |
| `repro-f5.mts` | `entriesBackOnX: ["open"]`, 1 run after the reload (exit 1) | `entriesBackOnX: ["open","closed"]`, 0 runs; no run on Y either (exit 0) |
| `repro-f5.mts --fix` | `entriesBackOnX: ["open"]`, 1 run (exit 1) | `entriesBackOnX: ["open","closed"]`, 0 runs (exit 0) |
| `repro-f6.mts` | `entriesBackOnX: ["open"]`, 1 run (exit 1) | `entriesBackOnX: ["open","closed"]`, 0 runs (exit 0) |
| `repro-f6.mts --back-to-closed` | 0 runs (exit 0) | 0 runs (exit 0) |
| `repro-f7.mts` (before: code at `44c6b54`) | `runsNothingOwes: 1`, the reply on the new branch (exit 1) | `runsNothingOwes: 0`, the new branch ends in `branch_summary` (exit 0) |
| `repro-f7.mts --no-nav` | 1 owed run on branch X (exit 0) | 1 owed run on branch X (exit 0) |
| `repro-f8.mts` (before: code at `3080f8e`) | `runsNothingOwes: 1`, the branch `[..., "branch_summary", "assistant:I continue the old task."]` (exit 1) | `runsNothingOwes: 0`, the new branch ends in `branch_summary`, `custom:local-wait:closed` (exit 0) |
| `repro-f8.mts --no-nav` | 1 owed resume with the new model (exit 0) | 1 owed resume with the new model (exit 0) |
| `repro-f9.mts` (before: code at `3080f8e`) | `runsAfterEsc: 1`, `resumeMessages: 1` (exit 1) | `runsAfterEsc: 0`, `resumeMessages: 0`, entries `["open","closed"]` (exit 0) |
| `repro-f9.mts --no-esc` | 1 owed resume after the tail (exit 0) | 1 owed resume after the tail (exit 0) |
| `repro-f10.mts` (before: code at `7668cc4`) | `runsAfterEsc: 1`, `resumeMessages: 1` (exit 1) | `runsAfterEsc: 0`, `resumeMessages: 0`, entries `["open","closed"]` (exit 0) |
| `repro-f10.mts --control` | 0 runs after the Esc (exit 0) | 0 runs after the Esc (exit 0) |
| `repro-f10.mts --no-esc` | 1 owed resume after the slow handler (exit 0) | 1 owed resume after the slow handler (exit 0) |

Since Pi 1.6, a `/tree` asks for no summary of a branch that holds only a failed
run. So `repro-f7.mts` and `repro-f8.mts` now start with a turn that works, and
the summary covers that turn.

## Findings

F1 to F6 describe the code at commit `343e195`, before the fixes, F7 the
code at `44c6b54`, and F8 and F9 the code at `3080f8e`. The check names in
parentheses are the mutant checks that now copy that code. All nine findings
have a live repro in Pi's real
`AgentSession`. The repros fake
only the model (a faux provider at `http://localhost:0`), the server check and
the timers.

### F1: a /clone during an idle wait starts a run on its own after a /reload in the clone

Steps (`mutant-fork-keeps-stale-entry`):

1. The user sends a prompt. The request to the local server fails with
   `Connection error.`
2. `TransientBackoff.turnEnd` hands the wait to `LocalIdleWait.start`. It writes
   an open `local-wait` entry (`idle-wait.ts:97-103`). The run ends.
3. The user runs `/clone`. Pi copies the whole branch, with the open entry, into
   a new session (`agent-session-runtime.js:174-235`,
   `session-manager.js:1205-1237`).
4. The new session gets `session_start` with reason `fork`. The controller does
   not restore the wait (`controller.ts:157-158`). The open entry stays on the
   clone's branch with no wait behind it.
5. The user works in the clone. No new `local-wait` entry is written, so the
   copied open entry stays the last one.
6. Within 48 h, the user runs `/reload` in the clone. `session_start` with
   reason `reload` calls `restoreIdleWait`. `openWait` finds the copied open
   entry, and `LocalIdleWait.restore` starts a wait (`controller.ts:168-180`).
7. The server answers. `run` sends "The local model server ... answers again.
   Continue the task from where it stopped." with `triggerTurn: true`. A run
   starts in the clone that nobody asked for.

Harm: an unrequested run in a session where the user does other work. The
model continues the old task of the first session there.

Live repro:

```
$ node formal/rate-limit-recovery/repro-f1.mts
{ "clone": true, "localWaitEntriesAfterFailure": ["open"], "localWaitEntriesBeforeReload": ["open"],
  "modelCallsBeforeReload": 2, "modelCallsAfterReload": 3, "runsStartedOnTheirOwn": 1,
  "resumeMessages": 1, "lastReply": "I continue the old task.", "extensionErrors": 0 }   (exit 1)
$ node formal/rate-limit-recovery/repro-f1.mts --no-clone
{ "clone": false, "localWaitEntriesBeforeReload": ["open", "closed"], "modelCallsBeforeReload": 2,
  "modelCallsAfterReload": 2, "runsStartedOnTheirOwn": 0, "resumeMessages": 0, ... }   (exit 0)
```

Fix options:

1. At `session_start` with reason `fork` or `new`, write a closed entry when the
   last `local-wait` entry on the branch is open. The fix uses this option,
   through the one rule of the F3 fix.
2. Put the session id in the entry, and restore only an entry of the same session.
3. Restore only an entry that this process or the process before it suspended
   (the `stop(true)` record), not the first open entry of `start`.

### F2: a message that steers into the failing run leaves the idle wait running, and it resumes a second time

Steps (`mutant-context-keeps-idle-wait`):

1. The user sends a prompt. The request to the local server is in flight.
2. The user types a second message, or a shell job report arrives. Pi queues it
   as a steer, because a run is active (`interactive-mode.js:2676-2681`,
   `agent-session.js:1857-1862`).
3. The request fails with `Connection error.` The idle wait starts, and the
   failed reply leaves the context.
4. After `agent_end`, Pi sees the queued message and continues the same run with
   `agent.continue()` (`agent-session.js:1440-1456`, `:1531-1561`). No
   `before_agent_start` fires, so `controller.ts:142-153` does not end the idle
   wait.
5. The continued request reaches the server and succeeds. The task goes on.
6. The idle wait's check answers. It sends its resume message with
   `triggerTurn: true` (`idle-wait.ts:172-178`). If the run still streams, the
   message steers into it. If not, a new run starts on its own.

The same root gives two waits at once (`mutant-context-keeps-idle-wait-one-wait`): the continued
request fails with a quota error or a short rate limit, and an in-run wait
starts while the idle wait goes on. Another extension's `agent_before_settle`
continue gives the same path with no steer
(`mutant-context-keeps-idle-wait-no-steer`).

Harm: a second "continue the task from where it stopped" for one failure. The
model gets an extra run or an extra message after the task already went on.

Live repro:

```
$ node formal/rate-limit-recovery/repro-f2.mts
{ "steer": true, "modelCallsBeforeRelease": 2, "localWaitEntriesBeforeRelease": ["open"],
  "modelCallsAfterRelease": 3, "resumeMessages": 1, "runsAfterTheTaskWentOn": 1,
  "lastReply": "I continue the task from where it stopped.", "extensionErrors": 0 }   (exit 1)
$ node formal/rate-limit-recovery/repro-f2.mts --report      (a shell job style report steers in: same result, exit 1)
$ node formal/rate-limit-recovery/repro-f2.mts --no-steer
{ "steer": false, "modelCallsBeforeRelease": 1, "modelCallsAfterRelease": 2, "resumeMessages": 1,
  "runsAfterTheTaskWentOn": 0, ... }   (exit 0)
```

Fix options:

1. In the `context` handler, end the idle wait with `yieldToRun()` when it is
   active: a new request carries the task on. This is `CONTEXT_ENDS_IDLE_WAIT`
   in the model.
2. In `TransientBackoff.turnEnd`, hand the wait to the idle wait only when Pi has
   no queued messages (`ctx.hasPendingMessages()`). This does not cover a
   continue from another extension's `agent_before_settle`.
3. In `LocalIdleWait.run`, before the resume, check that no request ran after
   the wait started (for example, a request counter that the `context` handler
   moves).

### F3: a late return to the session leaves the entry open, and a later /reload starts a run on its own

Found by the step-9 review (outside the first model's bounds). The model now
has the action `leave(late)`.

1. A local request fails, and the idle wait writes an open entry.
2. The user leaves the session (`/resume` to another one, or quits). The
   `session_shutdown` handler calls `idleWait.stop(true)`, which keeps the
   entry open (`controller.ts:160`).
3. The user comes back more than 10 min later (`/resume`, or
   `pi --continue`). `session_start(resume)` calls `restoreIdleWait` with
   the 10 min limit (`controller.ts:158`). `openWait` refuses the entry
   (`idle-wait.ts:63`). Nothing closes it.
4. The user works in the session. `before_agent_start` closes only a live
   wait (`idle-wait.ts:116-119`), so the open entry stays the last one.
5. A `/reload` within 48 h restores the wait (`controller.ts:168-180`).
   When the server answers, a "continue the task" run starts.

- Harm: an unrequested run that continues a task that the user gave up.
- Live repro: `node formal/rate-limit-recovery/repro-f3.mts` prints
  `runsStartedOnTheirOwn: 1` and `lastReply: "I continue the old task."`
  (exit 1). The control `--soon` (back at once) restores the wait at the
  return, the next prompt closes the entry, and no run starts (exit 0). The
  11 min gap is a patch of `Date.now`.
- Model: `mutant-late-return-keeps-stale-entry` violates `resumeOwed`.
- Fix: at each `session_start` that does not restore an open entry (reason
  `fork` or `new`, or a restore that the age limit refuses), write a closed
  entry when the last entry is open (`START_CLOSES_STALE_ENTRY`). This also
  fixes F1. The code uses this fix.

### F4: /tree while idle does not end the idle wait, and it resumes a task that is not on the branch

Found by the step-9 review. The model now has the action `tree(keepsEntry)`.

1. A local request fails, and the idle wait starts.
2. The user runs `/tree` and goes back to the first prompt. The TUI aborts
   only a run that is active (`interactive-mode.js:4645-4650`). The
   controller has no `session_tree` handler (`controller.ts:123-165`), so
   the idle wait goes on.
3. When the server answers, the idle wait sends "Continue the task from
   where it stopped". A run starts on a branch that holds only the system
   message. Pi put the user's prompt text back in the editor.

- Harm: an unrequested run on a branch with no task, while the user edits
  the prompt that they want to send.
- Live repro: `node formal/rate-limit-recovery/repro-f4.mts` prints
  `branchAfterNavigation: ["model_change","thinking_level_change","message:system"]`
  and `runsStartedOnTheirOwn: 1` (exit 1). The control `--no-nav` also makes
  one run, but that run is the resume that the failure is owed (exit 0).
- Model: `mutant-no-tree-handler` violates `resumeOwed`.
- Fix (now in the code, checked in Pi): in a `session_tree` handler, end the
  wait, and when the new branch ends in an open entry and no wait goes on,
  write a closed entry at the new leaf
  (`TREE_CLOSES_ON_ARRIVAL`). A handler that only ends the wait is not
  enough (F5), and a `session_before_tree` handler is not enough (F6).

### F5: /tree away and back, then /reload, starts a run on its own

Found by the round-2 review. It also breaks the F4 fix as first proposed.

1. A local request fails on branch X, and the idle wait writes an open entry.
2. The user runs `/tree` to an earlier point (branch Y). Pi moves the leaf,
   then emits `session_tree` (`agent-session.js:3381-3412`). If the wait
   ends now (the code as it is, when the server answers, or a
   `session_tree` handler as the first F4 fix proposed), its closed entry
   goes to branch Y.
3. The user runs `/tree` back to branch X. Its last local-wait entry is
   still "open".
4. A `/reload` within 48 h restores the wait (`controller.ts:168-180`), and
   a "continue the task" run starts.

- Harm: an unrequested run, as F3.
- Live repro: `node formal/rate-limit-recovery/repro-f5.mts` prints
  `"entriesOnY":["closed"]`, `"entriesBackOnX":["open"]` and
  `"runsStartedOnTheirOwnAfterReload":1` (exit 1). `--fix` ends the wait by
  hand right after the move, as a `session_tree` handler would. It prints
  `"entriesOnYAfterNav":["closed"]`, `"entriesBackOnX":["open"]` and
  `"runsStartedOnTheirOwnAfterReload":1` (exit 1). There is no control that
  passes, because the sound fix needs a product change.
- Model: `mutant-tree-only-ends-wait` (the /tree fix only ends the wait in
  `session_tree`) violates `resumeOwed`. `faithful` uses
  `TREE_CLOSES_ON_ARRIVAL` and passes.
- Fix: `TREE_CLOSES_ON_ARRIVAL` (see F4).
- Reach: in Pi's default tree view, the custom entries and the
  `context_edit` leaf do not show (`tree-selector.js:259-264, 283-285`). A
  move back to the visible error message gives a path without the open
  entry. So F5 and F6 need the "all" filter or a call such as
  `navigateTree(oldLeafId)` (RPC, the SDK or an extension).

### F6: the fix "close the entry before the leaf moves" does not fix F5

Found by the round-3 review.

1. A local request fails on branch X, and the idle wait writes an open entry.
2. A `session_before_tree` handler ends the wait before the leaf moves
   (`agent-session.js:3302-3310`, then the move at `:3381-3398`). Its closed
   entry is appended at the old leaf, as a child of it.
3. The user moves to branch Y, then back to the old leaf of X. That path
   stops before the closed entry, so it ends in "open".
4. A `/reload` restores the wait, and a run starts on its own.

- Live repro: `node formal/rate-limit-recovery/repro-f6.mts` prints
  `"entriesOnXAfterCancel":["open","closed"]`, `"leafXType":"context_edit"`,
  `"entriesBackOnX":["open"]` and `"runsStartedOnTheirOwnAfterReload":1`
  (exit 1). The control `--back-to-closed` (back to the closed entry itself)
  prints `"entriesBackOnX":["open","closed"]` and 0 runs (exit 0).
- Model: `mutant-tree-closes-before-move` violates `resumeOwed`.
- More harm of that fix (medium, no failing property): it ends the wait
  also when the navigation does not occur (a later extension cancels, Esc
  during the summary, or the summary fails). The user stays on the failed
  branch with no wait and no resume. `resumeOwed` checks only bad resumes,
  so no check catches this. `TREE_CLOSES_ON_ARRIVAL` does not have this
  problem, because Pi emits `session_tree` only after a move.

### F7: the idle wait resumes during a /tree summary, and the reply lands on the new branch

Found by the round-4 review, with the fixes of F1 to F5 in the code. The code
at `343e195` has the same window.

1. A local request fails on branch X, and the idle wait writes an open entry.
2. The user runs `/tree` with a summary. `navigateTree` awaits
   `generateBranchSummary` before it moves the leaf
   (`agent-session.js:3331-3343`, the move at `:3381-3398`, `session_tree` at
   `:3407-3413`).
3. The server answers during the summary. The idle wait closes its entry on X
   and sends its resume. Pi is not streaming, so `sendCustomMessage` starts a
   run (`agent-session.js:1865-1870`).
4. Pi moves the leaf and emits `session_tree`. Our handler finds no wait.
5. The run's reply "I continue the old task." goes on branch Y, after the
   `branch_summary`. Branch Y has no task.

- Harm: an unrequested run, and its reply on a branch with no task.
- Live repro: `node formal/rate-limit-recovery/repro-f7.mts` printed
  `"runsNothingOwes": 1` and the branch
  `[..., "branch_summary", "assistant:I continue the old task."]` (exit 1).
  The control `--no-nav` makes the one owed run on branch X (exit 0).
- Model: the model before had `/tree` as one step, so no check could find
  this. `treeBegin` and `treeEnd` now split it, and the invariant
  `resumeStaysOnBranch` states the promise. `mutant-idle-wait-ignores-busy`
  violates it in 10 steps: `userPrompt`, `context`, `messageEnd("local")`,
  `turnEnd`, `postRun`, `settleEnd`, `ourSettled`, `treeBegin`,
  `idleWaitEnds`, `treeEnd` (`ourSettled` is the F10 model step).
- Fix: a wait whose server answered resumes only when `ctx.isIdle()` is
  true. `isIdle` is false during a run, a compaction and a `/tree` summary
  (`agent-session.js:1072-1074`, `:1224-1227`). The wait checks again each
  second (`LocalIdleWait.untilIdle`, `idle-wait.ts:195`, `:208-224` at `3080f8e`). A move
  ends the wait through `session_tree`. An aborted summary lets the wait
  resume on X.

### F8: a model switch during a /tree summary resumes at once, and the reply lands on the new branch

Found by the round-5 review, with the F7 fix in the code.

1. A local request fails on branch X, and the idle wait starts.
2. The user runs `/tree` with a summary. Pi awaits the summary before it
   moves the leaf.
3. During the summary the user switches the model (Ctrl+P). `setModel` has
   no busy check (`agent-session.js:2008-2024`). Our `model_select` handler
   calls `idleWait.skip()`, which closed the entry and sent the resume at
   once, with no `isIdle` check. Pi is not streaming, so a run starts on X.
4. Pi moves the leaf under the run (`agent-session.js:3381-3398`), and the
   reply goes on branch Y, after the `branch_summary`.

- Harm: the same as F7.
- Live repro: `node formal/rate-limit-recovery/repro-f8.mts` printed
  `"runsNothingOwes": 1` and the branch
  `[..., "branch_summary", "assistant:I continue the old task."]` (exit 1).
  The control `--no-nav` switches while idle and gets the one owed resume.
- Model: `modelSelect` had the guard `not(treeBusy)`, with the false
  assumption that no switch comes during a summary. Without the guard,
  `mutant-skip-ignores-busy` violates `resumeStaysOnBranch` in 10 steps:
  `userPrompt`, `context`, `messageEnd("local")`, `turnEnd`, `postRun`,
  `settleEnd`, `ourSettled`, `treeBegin`, `modelSelect("a2")`, `treeEnd`.
- Fix: when Pi is not idle, `skip()` ends the server checks and gives the
  resume to `resumeWhenIdle`, as `run()` does after an answer. The move then
  ends the wait through `session_tree`, and a new run ends it at `context`.
  While Pi is idle, the switch still resumes at once.

### F9: an abort in the failed run's tail, after the server answered, does not end the wait

Found by the round-5 review. The F7 fix caused it.

1. A local request fails, and the idle wait starts in the failed run.
2. The server answers while the run still ends (here another extension's
   slow `agent_end` handler). The wait closes its line (`idle-wait.ts:191` at
   `3080f8e`) and waits in `untilIdle` for the end of the run (`:195`).
3. The user presses Esc, or an RPC client or an extension aborts. Pi aborts
   the run. No wait line hears the key, so the wait goes on.
4. The run ends, and the wait sends its resume: a run starts after the user
   stopped the work.

- Harm: an unrequested run right after an Esc.
- Live repro: `node formal/rate-limit-recovery/repro-f9.mts` printed
  `"runsAfterEsc": 1` and `"resumeMessages": 1` (exit 1). The control
  `--no-esc` gets the one owed resume.
- Model: the model's `esc` ended the wait in every case. The new state
  `iAnsweredIn` says that the line is closed, and `esc` then keeps the wait.
  `mutant-abort-keeps-answered-wait` violates `resumeOwed` in 9 steps:
  `userPrompt`, `context`, `messageEnd("local")`, `turnEnd`,
  `idleWaitEnds`, `esc`, `postRun`, `ourSettled`, `idleWaitEnds`.
- Fix: Pi emits `agent_settled` with `aborted: true` after an aborted run
  (`agent-session.js:683-690`). A new handler then ends the wait (now
  through `settled(true)`, `idle-wait.ts:124-128`). This also covers an abort
  that no wait line hears (an RPC abort). The round-6 review found a gap:
  when an extension that loads first has a slow `agent_settled` handler, the
  resume can come before our handler. That is F10. The faithful check first
  failed on an Esc during the settle step, so a run that ends at
  `settleEnd` after an abort ends the wait too.

### F10: an abort in the tail still gives a run when an earlier extension's agent_settled handler is slow

Found by the round-6 review (its H1, medium), with the F9 fix in the code.

1. A local request fails, and the idle wait starts in the failed run. The
   server answers in the run's tail, so the wait polls `ctx.isIdle()`.
2. The user presses Esc, or an extension aborts the run.
3. The run ends. Pi sets the run inactive first, so `isIdle()` is true
   (`agent-session.js:685`). Then it awaits each extension's `agent_settled`
   handler in load order (`:689`).
4. An extension that loads before rate-limit-recovery has a slow
   `agent_settled` handler. The poll sees `isIdle() === true` in this gap
   and sends the resume. Our handler comes after it and finds no wait.
5. Pi starts the resume run after the settle: a run after the Esc.

- Harm: as F9, but only with another extension that loads first and has a
  slow `agent_settled` handler. No extension of pi-extras does that.
- Live repro: `node formal/rate-limit-recovery/repro-f10.mts` printed
  `"runsAfterEsc": 1` and `"resumeMessages": 1` (exit 1). The control
  `--control` (no slow handler) and `--no-esc` (the one owed resume) exit 0.
- Model: `postRun` and `settleEnd` made the run idle and ran our handler in
  one step. They now go to the phase `settling`, where Pi is idle, and the
  new step `ourSettled` is our handler. `mutant-resume-before-our-settle`
  violates `resumeOwed` in 8 steps: `userPrompt`, `context`,
  `messageEnd("local")`, `turnEnd`, `idleWaitEnds`, `esc`, `postRun`,
  `idleWaitEnds`.
- Fix: a wait that starts in a run (`start(ctx, wait, true)` from the run's
  `turn_end`) resumes only after our `agent_settled` handler has called
  `settled()` for that run. `skip()` uses the same rule. A restored wait has
  no run, so it needs only `isIdle()`.

### F11: a switch away and back to the local model during a deferred resume still resumes

Found by the round-6 review (its L3, low), with the F8 fix in the code.

1. The idle wait for model A defers its resume after a switch to model B
   during a `/tree` summary or a run (F8 fix).
2. The user switches back to model A. `skip()` returned at once for the
   waited-for model, so the deferred resume stayed.
3. When Pi is idle, the resume run goes to model A with the text "The model
   changed during the wait". No check saw A's server answer.

- Harm: one wasted request and a wrong message. If the server is still down,
  the run fails and a new idle wait starts.
- Repro: the reviewer's `orders6.mts summary-switch-back-abort`, and the
  unit test "a switch away and back to the waited-for model during a
  deferred resume checks the server again", which failed before the fix.
- Model: none. `MAX_SELECTS = 1` allows one model switch per trace.
- Fix: a switch back to the waited-for model during a deferred resume aborts
  it and starts the server checks again (`idle-wait.ts:167-171`).

## Review (skill step 9)

Rounds 1 to 3 read the record of the code at `343e195`. Their line numbers
refer to that commit.

A fresh Opus 5.5 reviewer read each action against the code and Pi. It ran
the repros, the platform checks and the replay. It found F3 and F4 (both
high, with live repros), and the record now models both. Other points:

- Medium, no repro: the `_prepareRun` window. Pi sets the session busy
  (`agent-session.js:1424`), then awaits `_prepareRun` (`:1428`), which can
  compact before it emits `before_agent_start` (`:1485-1488`). If the idle
  wait answers in that window, its message steers into the user's new run
  (`:1857-1862`), and `controller.ts:151` `idleWait.cancel()` comes too
  late. The model and the replay's fake Pi make this one step.
- Low: `clone` has the guard `not(running)`, but `/clone` has no guard
  (`interactive-mode.js:4581`): the fork aborts the run first. The action
  also keeps `queued` into the new session.
- Low: `/fork` from an earlier message is not modeled. It can copy an open
  entry, as `/clone` does in F1.
- Weak points of the model: the error kind is not tied to the selected model;
  one boolean stands for the idle wait, so the stale-run guard at
  `idle-wait.ts:170` (`active?.controller !== controller`) is not covered;
  `MAX_CANCELS = 1` is shared by Esc and the cancel command, and there is no
  switch back after a model switch; the transient budget counts waits, but
  the code budgets time (the replay moves the clock to match).
- Fix options of F1: the options "put the session id in the entry" and
  "restore only a suspended entry" do not cover F3. Use the F3 fix.

Round 2 (a second fresh Opus 5.5 reviewer, on the changes after round 1)
found F5 (high, with a live repro). The record now models it: two
navigations, two branches and `offOpen`. Other round-2 points:

- `leave` and `reload` now use `entryOpen or iActive`: `stop(true)` writes
  an open entry for a wait that is active (`idle-wait.ts:143-147`), also
  when the branch has no open entry.
- Medium, no repro: `/tree` with a summary awaits `generateBranchSummary`
  (`agent-session.js:3330`). The session is not streaming, and `_startRun`
  has no `isCompacting` guard (`:1423`). If the idle wait answers in that
  window, a run starts on the old branch, and the leaf then moves under it.
- Round 3 (a third fresh Opus 5.5 reviewer, on the changes after round 2)
  found F6 (high, with a live repro and a Quint repro): the round-2 fix
  `TREE_CLOSES_BEFORE_MOVE` was wrong, and the model step for it was wrong.
  The record now models it as Pi does, `mutant-tree-closes-before-move`
  shows it, and `faithful` uses `TREE_CLOSES_ON_ARRIVAL`. The owner accepted
  F6 as it is.
- Medium: the F3 fix text says that `START_CLOSES_STALE_ENTRY` also fixes F1.
  No check tests that claim. The fix also does not cover a restore that
  `!localRetry` or `!interactiveMain` refuses. Both points are closed now:
  `faithful` has only the one rule (no `FORK_CLOSES_ENTRY`) and passes, and
  the code closes the entry after each restore that it does not do
  (`controller.ts:164-166`), with a real-Pi test for `localRetry` off.

Round 4 (a fourth fresh Opus 5.5 reviewer, on the fixes of F1 to F5 and the
record at `44c6b54`) found F7 (high, with a live repro in real Pi). It
confirmed each changed action against the code and Pi, ran all tests,
repros, platform checks and four TLC checks, and ran the 14 new tests on a
copy of the code before the fix (9 failed). It also found wrong citations
and three false statements in the record. The record now has the F7 fix,
the new actions and property, and the corrections.

Round 5 (a fifth fresh Opus 5.5 reviewer, on the F7 fix and the record at
`3080f8e`) found F8 (high) and F9 (medium, caused by the F7 fix), both with
live repros in real Pi and TLC repros. It also found 4 loose citations and 7
false or stale statements: the `modelSelect` assumption of F8, the "Open
points" text on inputs during a summary, a witness that did not reach an
answer during a summary (0 of 215 traces did), the stale `faithful` text in
`fv.json`, a misplaced witness comment, and the `esc` text and rule of F9.
The record now has the fixes of F8 and F9, the corrected text and
citations, and these model changes from its notes: an Esc during a summary
(`treeAbort(true)`) also cancels a wait whose line is open (`wait.ts:52-57`),
and the cancel command can come during a summary
(`interactive-mode.js:2665-2669`).

Round 6 (a sixth fresh Opus 5.5 reviewer, on the F8 and F9 fixes and the
record at `7668cc4`) found 0 critical, 0 high, 1 medium and 3 low problems,
with live repros: F10 (its H1, medium, also a TLC repro), F11 (its L3), and
the two lost resumes L1 and L2 (see "Open points"). It confirmed the F8 fix
for 7 orders of model switches, the 4 TLC checks it ran, the replay, the
SDK and unit tests, and the fail of the F8 and F9 tests on the old code. It
also found 3 wrong citations (the F7 and F8 rows of "Fixes", and
`controller.ts:247` in `fv.json`) and 7 false or stale statements: the RPC
claim of F9, the "one synchronous segment" of an aborted settle, the
replay's one-call settle, the open points, the claim that `iAnsweredIn`
changes no behavior, the stale bound names `assume-fix`, and the test count
of `rate-limit-idle-wait.test.ts`. The record now has the fixes of F10 and
F11 and the corrections.

Round 7 (a seventh fresh Opus 5.5 reviewer) reads this final record: the
model, `fv.json` and this README, after the last change to them. Its result
is in the task's review note.

## Survivors

| Check | Why it survives |
|---|---|
| survivor-context-keeps-ready | Three places clear `ready`: `before_agent_start`, `context` and `message_end`. Each one alone is enough in the model. |
| survivor-start-keeps-ready | The same: the `context` event of the first request clears both flags. |
| survivor-message-end-keeps-ready | The same: `context` came before the reply. |
| survivor-transient-wait-ignores-abort | Without the abort check before the transient wait (`transient.ts:394`), the wait runs after an Esc. The check after the wait (`transient.ts:427`) and the end of the aborted run stop the resume. Only a wasted wait is left, and no property states that. The replay of this trace set does not catch this change (see "Conformance replay"). |
| survivor-user-run-keeps-idle-wait | Without the `idleWait.cancel()` in `before_agent_start` (`controller.ts:176`), the user's new run still ends the wait: at its first request (`context`, F2 fix), or at its aborted `agent_settled` (F9 fix). A model switch in that run now waits for idle (F8 fix), so it no longer resumes into the run. The code still needs the cancel for a run that fails before `context` (an auth or routing failure), which the model leaves out. The replay catches the removal (trace 206). It broke `resumeOwed` at `3080f8e`. |
| survivor-carried-run-keeps-idle-wait | The same for `idleWait.yieldToRun()` (`controller.ts:175`) and a run of another extension (a shell job report). The replay catches the removal (trace 123). |
| survivor-model-switch-keeps-hibernation | Without the cancel on a switch out of scope (`controller.ts:161`), the scope check after the wait (`controller.ts:373`) still stops the resume. The mutant with both removed breaks `resumeOwed`. |

Each invariant breaks on at least one mutant: `resumeOwed` (12 mutants),
`withinBudgets` (3), `openEntryHasWait` (2: `mutant-cancel-keeps-entry-open`
and `mutant-fork-keeps-stale-entry-open-entry`), `oneWait` (1:
`mutant-context-keeps-idle-wait-one-wait`, the code before the F2 fix),
`resumeStaysOnBranch` (2: `mutant-idle-wait-ignores-busy` and
`mutant-skip-ignores-busy`, the code before the F7 and F8 fixes).

The guard `if (this.active) return;` in `LocalIdleWait.closeStale`
(`idle-wait.ts:146`) is not in the model as a separate step. Both callers end
the wait first (`stop()` at `session_start`, `cancel()` at `session_tree`), so
no behavior needs the guard today. It keeps a later caller from closing the
entry of a wait that goes on. The replay does not catch its removal (see
"Conformance replay").

## Conformance replay

`tests/rate-limit-recovery-conformance.test.mts` replays all 219 traces
(200 random, 19 witnesses) from `traces.itf.jsonl.gz` against the real
`Recovery` class, with its real `TransientBackoff` and `LocalIdleWait`. After
each step it compares 16 fields: the fake Pi's phase, queue, abort flag and
model, `pending`, `ready`, `attempts`, `spentMs`, `active`, the transient
`pending`, `ready`, `waiting` and rate-limit streak, the idle wait, the last
`local-wait` entry of the branch, and the last `local-wait` entry of the
other branch (`offOpen`, new with the fix). The traces come from the fixed
model. The fake Pi emits `session_tree` after it swaps the branches, as Pi
does (R13), and its `ctx.isIdle()` is false during a run and during a
`/tree` summary (`treeBegin` to `treeEnd` or `treeAbort`). A run that ends
goes to the phase `settling` first, where `ctx.isIdle()` is true and the run
has no signal, as in Pi's settle (`agent-session.js:685-689`). The step
`ourSettled` then emits `agent_settled`, with `aborted` as Pi does. The witnesses
make the traces reach the fix paths: a request that ends the idle wait
(`witnessNoContextEndsIdle`), a close at `session_start` in a clone
(`witnessNoForkClose`) and after a late return (`witnessNoLateClose`), a close
on a `/tree` arrival (`witnessNoTreeClose`), a server that answers during a
`/tree` summary (`witnessNoSummaryAnswer`, F7), a model switch during a
summary (`witnessNoSummarySwitch`, F8), an answer while the failed run is
active (`witnessNoRunAnswer`), an aborted run whose `agent_settled` ends the
wait (`witnessNoSettledEnds`, F9), an Esc during a summary that cancels the
wait (`witnessNoTreeEsc`), an answered wait in the `settling` gap
(`witnessNoSettleGap`, F10), a switch out of scope that cancels a hibernation
(`witnessNoScopeCancel`), and an Esc between `message_end` and `turn_end`
(`witnessNoAbortBeforeTurnEnd`).

The ghost `iAnsweredIn` records where the answer or the switch came (in a
run or in a summary). Without it, the summary witnesses were reached by an
answer in the run and a `/tree` before the resume, and no trace had the
answer or the switch during the summary. In the trace set of this commit, an
answer during a summary is in trace 213, a switch during a summary in trace
216, an aborted run whose `ourSettled` ends the wait in traces 174 and 217,
a poll in the `settling` gap in traces 123, 191, 205 and 210, and an Esc
during a summary in traces 123, 205 and 218.

A gap remains: the traces 213 and 216 end at their witness state, and no
trace has a step after a deferred answer or switch during a summary (the
move, or an aborted summary). The live tests of F7 and F8 cover that path.

The fake Pi copies the model's Pi rules. The replay cannot show that those
rules are true of Pi. `check-platform.mts` and the repros do that.

One-guard changes to the real code, on the trace set of this commit (each
restored; after the run, `git diff -- lib extensions` was empty):

| Change | Result |
|---|---|
| `controller.ts:154` without `this.idleWait.yieldToRun()` (F2 fix) | caught (trace 18, `context`: `iActive`) |
| `controller.ts:185` without `closeStaleWait` at `session_start` (F1 and F3 fix) | caught (trace 209, `clone`: `entryOpen`) |
| `controller.ts:185` `closeStaleWait` only for the reasons `fork` and `new` (F3 fix) | caught (trace 210, `leave`: `entryOpen`) |
| `controller.ts:185` `closeStaleWait` not for the reason `fork` (F1 fix) | caught (trace 209, `clone`: `entryOpen`) |
| `controller.ts:190` without `this.idleWait.cancel()` in `session_tree` (F4 fix) | caught (trace 78, `tree`: `iActive`) |
| `controller.ts:191` without `closeStaleWait` in `session_tree` (F5 fix) | caught (trace 211, `tree`: `entryOpen`) |
| `idle-wait.ts:233` without `untilIdle` (F7 fix) | caught (trace 2, `idleWaitEnds`: `queued`) |
| `idle-wait.ts:173-181` `skip()` without the busy branch (F8 fix) | caught (trace 41, `modelSelect`: `queued`) |
| `idle-wait.ts:127` `settled()` without the cancel of an aborted run (F9 fix) | caught (trace 174, `ourSettled`: `iActive`) |
| `idle-wait.ts:278` `readyToResume()` without `!this.pendingSettle` (F10 fix) | caught (trace 123, `idleWaitEnds`: `queued`) |
| `idle-wait.ts:146` `closeStale` without the active guard | missed: both callers end the wait first, so no trace reaches the guard (see "Survivors") |
| `controller.ts:176` without `this.idleWait.cancel()` | caught (trace 206, `userPrompt`: `iActive`) |
| `controller.ts:175` without `this.idleWait.yieldToRun()` | caught (trace 123, `otherMessage`: `iActive`) |
| `controller.ts:152` without the `ready` resets in `context` | caught (trace 2, `context`: `tReady`) |
| `controller.ts:405` continue without `shouldResume` | caught (trace 7, `settleEnd`: `phase`) |
| `controller.ts:161` without the cancel on a switch out of scope | caught (trace 194, `modelSelect`: `phase`) |
| `transient.ts:394` without `runSignal.aborted` | caught by chance (random trace 30, `turnEnd`: `iActive`). Older trace sets missed it. A witness trace ends at its witness state, so `witnessNoAbortBeforeTurnEnd` reaches the Esc but not the `turnEnd` after it. The model mutant is a survivor (`survivor-transient-wait-ignores-abort`). |
| `idle-wait.ts:160` `cancel()` writes no closed entry | caught (trace 18, `context`: `entryOpen`) |
| `core.ts:73` without the attempt cap | not run again. On the first trace set it was missed: in the traced bounds the wait budget (2 waits) refuses the third wait at the same point. The model mutant `mutant-no-attempt-cap` uses a budget of 3 to show it. |

## Pi rules in the model

`node formal/rate-limit-recovery/check-platform.mts` runs a probe extension in
Pi's real `AgentSession`. All 7 rules print `ok`:

| Rule | How it was checked |
|---|---|
| R1 A failed reply: `message_end`, `turn_end`, `agent_end`, `agent_before_settle`, `agent_settled`. | check-platform.mts |
| R2 Pi awaits an async `turn_end` handler before `agent_end`. | check-platform.mts |
| R3 A steer queued while the run starts goes into the first request. | check-platform.mts |
| R4 A steer queued during the failing request continues the same run: a new `context`, no `before_agent_start`, no `agent_before_settle`. | check-platform.mts, repro-f2.mts |
| R5 An abort during the `turn_end` wait aborts `ctx.signal`, and the run ends with no `agent_before_settle`. | check-platform.mts |
| R6 `agent_before_settle` continue gives a new request in the same run, with no `before_agent_start`. | check-platform.mts |
| R7 `sendCustomMessage` with `triggerTurn` steers into an active run, and starts a run while idle. | check-platform.mts, repro-f2.mts |
| R8 `/clone` copies the branch with custom entries; the clone gets `session_start` with reason `fork`; `reload()` gives `session_start` with reason `reload`. | repro-f1.mts |
| R9 In the TUI, Esc while a run streams clears the queues and aborts (`interactive-mode.js:2377-2379`, `:3852-3869`); `ctx.abort()` does the same through the TUI's `abortHandler` (`interactive-mode.js:1478-1480`). | source only (no TUI in the scripts) |
| R10 The TUI refuses `/reload` while a run streams (`interactive-mode.js:5328-5332`). | source only |
| R11 `setModel` has no streaming guard, so `model_select` can come during a run (`agent-session.js:2008-2024`). | source only |
| R12 Extension commands run at once, also while a run streams (`agent-session.js:1636-1644`). | source only |
| R13 `navigateTree` moves the leaf, then emits `session_tree`, so an entry that a `session_tree` handler appends goes on the new branch (`agent-session.js:3381-3398`, the emit at `:3407-3413`). | repro-f4.mts and repro-f5.mts after the fix (the new branch ends in the closed entry) |
| R14 At `session_start` with reason `fork`, `ctx.sessionManager.getBranch()` is the new session's branch, and an appended entry goes there. | repro-f1.mts after the fix (the clone's branch ends in the closed entry) |
| R15 `ctx.isIdle()` is false during a `/tree` summary, and true again after the move (`agent-session.js:1072-1074`, `:1224-1227`). | repro-f7.mts after the fix (no run during the summary) |

## Test coverage table

Input for a later task that removes tests after mutation testing. No test was
removed or weakened. The fixes added `tests/rate-limit-resume-sdk.test.mts` and
eight tests in `rate-limit-idle-wait.test.ts`, and the replay compares one more
field. Two tests in `rate-limit-extension.test.ts` now emit `agent_settled`
after the run, as Pi does (F10).

| Test file (or test) | Covered by | Verdict |
|---|---|---|
| rate-limit-extension.test.ts: "a completed wait commits canonical resume context and consumes one continuation" | `hibernateTimer`, `postRun`; mutant-ready-survives-new-run; replay | covered by the model (resume count); keeps value for the resume note text and the context_edit entries |
| rate-limit-extension.test.ts: "a queued continuation taking over consumes ready without requesting another" | `postRun` queued branch, `context`; replay | covered by the model |
| rate-limit-extension.test.ts: "normal Esc/Ctrl+C cancels without resume injection" | `esc`; replay | covered by the model for the resume; keeps value for Ctrl+C consumption and `unsubscribed` (review) |
| rate-limit-extension.test.ts: "Kitty key release is ignored and an Anthropic model switch retains the wait" | `modelSelect` same scope | keeps value: key release parsing is not in the model |
| rate-limit-extension.test.ts: "switching out of provider scope aborts without a stale resume" | survivor-model-switch-keeps-hibernation, mutant-model-switch-resumes-out-of-scope; replay | covered by the model |
| rate-limit-extension.test.ts: "limits cannot produce an unbounded retry loop or excessive aggregate wait" | `withinBudgets`; mutant-no-attempt-cap, mutant-no-wait-budget | covered by the model for the counts; keeps value for the refusal text (review) |
| rate-limit-extension.test.ts: "session_start/session_shutdown cancels an active wait without stale continuation" | not in the model (`reload` only while idle; `generation` epoch not modeled) | keeps value: it tests the epoch guard, which the model leaves out |
| rate-limit-extension.test.ts: "cancellation winning the deadline race never injects a resumed notice" | `esc`, `cancelCommand` | keeps value: the model folds the timer's end and the check at `controller.ts:373` into one step, so it cannot reach the race. This is the only test of `signal.aborted` at `controller.ts:373` (review) |
| rate-limit-extension.test.ts: "a local server's wait leaves the run ..." | `turnEnd` local branch, `idleWaitEnds`; replay | covered by the model; keeps value for the live line text and the probe URL (fix: c9279cb) |
| rate-limit-extension.test.ts: "the resumed run keeps the outage ..." | not in the model (outage counts left out) | keeps value: guards fix: 72d7077 |
| rate-limit-extension.test.ts: "a message from the user ends the idle wait: nothing starts on its own" | survivor-user-run-keeps-idle-wait; replay (trace 206) | keeps value: the guard is a survivor in the model (needed only for a run that fails before `context`), and this test checks it directly |
| rate-limit-extension.test.ts: "a reload or an update restart goes on with an open wait from the session" | `reload`; witness `witnessNoRestore` | partly covered; keeps value: it checks the new `at` of the entry and the update-restart path, which the model leaves out (review) |
| rate-limit-extension.test.ts: "a new process goes on with a wait only right after the old one stopped" | `leave(late)` models the 10 min limit after a return; the update restart path and the stop time are not in the model | keeps value: guards fix: e4c71a8 (review) |
| rate-limit-extension.test.ts: "a shutdown during the wait writes the stop time for the next process" | not in the model (`at` time) | keeps value: guards fix: e4c71a8 |
| rate-limit-extension.test.ts: "with a draft in the editor, Esc and Ctrl+C belong to the editor" | not in the model (the model assumes an empty editor) | keeps value: guards fix: e4c71a8 |
| rate-limit-extension.test.ts: "a shell job report during the wait keeps the outage" | survivor-carried-run-keeps-idle-wait; replay (trace 123) | keeps value: the guard is a survivor in the model, and this test checks it directly; also the outage start time (fix: e4c71a8) |
| rate-limit-extension.test.ts: "the cancel command ends the idle wait, and status shows it" | `cancelCommand` | covered by the model; keeps value for the status text |
| rate-limit-extension.test.ts: transport tests (provider guards, legacy API warning, disposal failure, setup failure), "detection defaults to fail-fast", "print/json/rpc sessions never auto-wait", "append-entry setup failure", "clock rollback", "overslept elapsed time", "UI setup failure", "/rate-limit-recovery on|off", "shutdown clears an active wait and commands preserve unrelated config", "a print-mode main session keeps the budget", "the context hook keeps only the last resume message" | not in the model | keeps value: transport, modes, faults, clock arithmetic, config and text are left out |
| rate-limit-idle-wait.test.ts: "Esc ends the wait: no run starts", "a second start replaces the first wait" | `esc`, `turnEnd` local branch; replay | partly covered: "Esc ends the wait" is covered by the model. "A second start replaces the first wait" keeps value: it tests the guard at `idle-wait.ts:227` (and `:259`), which one boolean in the model cannot express (review) |
| rate-limit-resume-sdk.test.mts (22 tests: F1 to F10 in real Pi, their controls, a restore that the config refuses) | `faithful`, the F mutants | keeps value: real Pi, the regression tests of F1 to F6; the model cannot show the Pi rules R13 and R14 |
| rate-limit-idle-wait.test.ts: "closeStale closes only an open last entry, and only with no wait going on" | `clone`, `leave`, `tree` (the close only) | keeps value: the active guard and entries of other extensions are not in the model |
| rate-limit-idle-wait.test.ts: the 4 tests of a wait while Pi is busy (resume when idle, cancel, a failed check, a model switch) | `idleWaitEnds` with `IDLE_WAIT_WAITS_FOR_IDLE`, `modelSelect` with `SKIP_WAITS_FOR_IDLE` | keeps value: the failed check and the poll are not in the model |
| rate-limit-idle-wait.test.ts: "a wait that starts in a run resumes only after settled()" (F10) | `ourSettled` with `WAIT_FOR_OUR_SETTLE`; mutant-resume-before-our-settle | covered by the model; keeps value as a unit test of `settled()` |
| rate-limit-idle-wait.test.ts: "a switch away and back to the waited-for model during a deferred resume checks the server again" (F11) | not in the model (`MAX_SELECTS = 1`) | keeps value: the only test of F11 |
| rate-limit-idle-wait.test.ts: "a context whose isIdle fails is reported and counts as idle", the 2 tests "a failure of the live line (ui, tick)" | not in the model (faults) | keeps value |
| rate-limit-idle-wait.test.ts: the other 7 tests (entry fields, stop and suspend records, restore checks at once, fallback timer, fresh entry, last resume message) | partly `reload` | keeps value: entry fields, timers and the stop time are left out (fix: e4c71a8, c9279cb) |
| rate-limit-transient.test.ts: "cancelling during the wait ends the run without resuming", "skipping the wait (a model switch) resumes at once and releases the timer" | `esc`, `cancelCommand`, `modelSelect`; replay | covered by the model; keeps value for the timer release |
| rate-limit-transient.test.ts: "an exhausted budget ends the run with a non-retryable message and no wait" | mutant-no-streak-budget | covered by the model for the count; keeps value for the message text |
| rate-limit-transient.test.ts: the other 20 tests (classification, schedule, hints, proxy retries, messages, tools) | not in the model | keeps value: classification and schedules are left out (fix: 539145b, 6a89499, 47c2b3b) |
| rate-limit-sdk.test.mts: "queued steer/followUp preserves Pi queue semantics with one recovery" | R4, `postRun` queued branch | covered by the model for the resume count; keeps value as a real-Pi test |
| rate-limit-sdk.test.mts: "a failure before context preparation cannot repeat a consumed continuation" | `beforeSettle` consumes ready | unsure: the model has no failure before `context` |
| rate-limit-sdk.test.mts: "repeated quota errors stop after a bounded number of recovery attempts" | `withinBudgets` | covered by the model; keeps value as a real-Pi test |
| rate-limit-sdk.test.mts: the other 9 tests | not in the model | keeps value: real Pi, history shape, native retry, tools, TUI input |
| rate-limit-local.test.ts: "Esc during a check ends the local wait with no resend" | `esc` | keeps value: the model has no in-run local wait (a `TransientBackoff` wait with no idle wait) (review) |
| rate-limit-local.test.ts: the other 26 tests (local detection, probe, wait loop timers, outage counts, messages) | not in the model | keeps value: guards fix: b96bac5, 72d7077, 69ac5c0, c9279cb |
| rate-limit-wait.test.ts | not in the model (timer and widget) | keeps value |
| rate-limit-core.test.ts | not in the model (parsing, scopes, plan arithmetic) | keeps value |
| rate-limit-connection.test.ts | not in the model (classification) | keeps value: guards fix: 47c2b3b, 4775c4b |
| rate-limit-transient-http.test.mts | not in the model (HTTP transport) | keeps value |
| rate-limit-first-event.test.ts, rate-limit-first-event-http.test.mts | not in the model (stall watchdog) | keeps value: guards fix: 94a0ec1 |
| rate-limit-transport.test.ts, rate-limit-http-sdk.test.mts | not in the model (transport guard) | keeps value: guards fix: 4c4b59f |
| rate-limit-child-guard.test.ts, rate-limit-child-sdk.test.mts | not in the model (subagents) | keeps value |
| rate-limit-plan-limit.test.ts, rate-limit-plan-limit-http.test.mts | not in the model (ChatGPT plan limits) | keeps value |
| virtual-model.test.ts (recovery under a virtual model) | not in the model (routed scope) | keeps value |
| subagents-fallback.test.ts, tab-status-background.test.mts, plan-billing.test.ts, package-contract.test.mjs | not in the model (they use text helpers, `waitUI`, `scopeFor`, the package list) | keeps value |

## Commands

```sh
node skills/formal-verification/scripts/fv.mjs check formal/rate-limit-recovery --workers 1
node skills/formal-verification/scripts/fv.mjs check formal/rate-limit-recovery --only faithful --trace
node skills/formal-verification/scripts/fv.mjs traces formal/rate-limit-recovery
node --test tests/rate-limit-recovery-conformance.test.mts
node --test tests/rate-limit-resume-sdk.test.mts
node formal/rate-limit-recovery/check-platform.mts
node formal/rate-limit-recovery/repro-f1.mts      # and --no-clone
node formal/rate-limit-recovery/repro-f2.mts      # and --no-steer, --report
node formal/rate-limit-recovery/repro-f3.mts      # and --soon
node formal/rate-limit-recovery/repro-f4.mts      # and --no-nav
node formal/rate-limit-recovery/repro-f5.mts      # and --fix
node formal/rate-limit-recovery/repro-f6.mts      # and --back-to-closed
node formal/rate-limit-recovery/repro-f7.mts      # and --no-nav
node formal/rate-limit-recovery/repro-f8.mts      # and --no-nav
node formal/rate-limit-recovery/repro-f9.mts      # and --no-esc
node formal/rate-limit-recovery/repro-f10.mts     # and --control, --no-esc
node skills/formal-verification/scripts/fv.mjs drift formal/rate-limit-recovery
```

## Open points

- The `_prepareRun` window (medium, no repro). See "Review (skill step 9)".
  The F7 fix probably closes it too: `_startRun` sets the run active before
  `_prepareRun` (`agent-session.js:1424`), so `ctx.isIdle()` is false, the
  wait does not resume, and `before_agent_start` then ends it. This comes
  from the source only. No test or check covers it.
- The model assumes that no user prompt or other message comes during a
  `/tree` summary. Pi allows a shell job report then: it starts a run, and
  the move then puts that run on the new branch. The run is not ours. Its
  first request reaches our `context` handler, which ends the idle wait
  (F2 fix), so no resume of ours comes after it. The model switch (F8), the
  cancel command and Esc during a summary are in the model now.
- Two lost owed resumes, caused by the F9 fix (round 6, L1 and L2, low, live
  repros by the reviewer in `orders6.mts`). The TUI aborts the failed run
  before a session switch (`agent-session-runtime.js:102-105`) and before
  `/tree` (`interactive-mode.js:4646-4650`). The aborted `agent_settled` then
  ends the wait. After a return within 10 min (L1), or after a `/tree`
  summary that fails or is aborted (L2), no resume comes, and the user must
  type "continue". This is a liveness loss: the model checks only safety,
  and its `leave` and `treeBegin` need an idle Pi, so it cannot reach these
  orders. Not fixed on purpose: our handler cannot tell these aborts from a
  user's Esc or an RPC abort, and keeping the wait would bring back the F9
  run after a stop.
- In the short `settling` gap the model allows only the idle wait's poll and
  a model switch. Pi also allows other inputs then. They are out of the
  model.
- R9 to R12 are from the Pi source only. No script runs the TUI.
- The model has no failure before `context` (auth or routing). A test in
  rate-limit-sdk.test.mts covers that case.
