// Rate-limit recovery: a model of the three wait machines of
// lib/rate-limit-recovery (quota hibernation in controller.ts, the in-run
// transient backoff in transient.ts, and the local idle wait in idle-wait.ts)
// and the Pi run that feeds them events. Each action is one synchronous
// segment of the code (the code between two awaits), so the checker tries
// every order in which the event loop can run them. The file:line comments
// name the code each action stands for, at the syncCommit of fv.json.
//
// The error classification (core.ts parseRateLimit, transient.ts
// isTransientRateLimit and connectionFailure, local.ts localTarget) is not
// modeled: each failed request picks one error kind nondeterministically.
//
// Pi 1.4.0: dist/core/agent-session.js (AS), dist/core/agent-session-runtime.js
// (ASR), dist/modes/interactive/interactive-mode.js (IM), and
// pi-agent-core dist/agent-loop.js (AL) and dist/agent.js (AG).
module recovery {
  // ---- Bounds. A pass covers only these sizes (README.md). ----
  pure val MAX_RECOVERIES = 2   // config.maxRecoveries (hibernations per run)
  pure val BUDGET = 2           // config.maxWaitSeconds, in units of one quota wait
  pure val MAX_STREAK = 2       // transient waits per streak that the budget allows
  pure val MAX_REQUESTS = 3     // model requests (context events) in a trace
  pure val MAX_INPUTS = 2       // user prompts and other extension messages
  pure val MAX_SELECTS = 1      // model switches
  pure val MAX_CANCELS = 1      // Esc presses and /rate-limit-recovery cancel
  pure val MAX_RELOADS = 1
  pure val MAX_CLONES = 1
  pure val MAX_NAVS = 2         // session_start(resume) and /tree navigations, shared

  // ---- Platform switches. The faithful model is Pi as it is. ----
  // Another extension's agent_before_settle handler can return continue
  // (AS:1566-1590: shouldContinue = result.continue || hasQueuedMessages),
  // and Pi's own retry or compaction can continue the run (AS:1531-1561).
  pure val OTHER_EXTENSION_CONTINUES = true
  // /clone is fork(leaf, { position: "at" }) (IM:4581-4588). It copies the
  // whole branch, custom entries too (session-manager.js:1205-1237), and the
  // new session gets session_start with reason "fork" (ASR:216-230).
  pure val CLONE_COPIES_ENTRIES = true

  // ---- The fixes of F1 to F5 and F7 to F9. True is the code. A mutant check sets one
  // to false to copy the code before that fix. ----
  // F2 fix: any new request of a run ends the idle wait, as a new run does.
  // The context handler calls idleWait.yieldToRun() (controller.ts:154).
  pure val CONTEXT_ENDS_IDLE_WAIT = true
  // F1 and F3 fix: a session_start that does not restore an open entry (a
  // fork, a new session, or a restore that the age limit refuses) writes a
  // closed entry (controller.ts:182-185, closeStaleWait :214-219).
  pure val START_CLOSES_STALE_ENTRY = true
  // F4 and F5 fix: a session_tree handler ends the idle wait (its closed
  // entry goes at the new leaf), and when the new branch ends in an open entry
  // and no wait goes on, it writes a closed entry there too
  // (controller.ts:187-192).
  pure val TREE_CLOSES_ON_ARRIVAL = true
  // F7 fix: a wait whose server answered resumes only when Pi is idle (no
  // run, no compaction, no /tree summary): LocalIdleWait.untilIdle polls
  // ctx.isIdle() (idle-wait.ts:228, :232-239, :246-262; agent-session.js:1072-1074).
  pure val IDLE_WAIT_WAITS_FOR_IDLE = true
  // F8 fix: a model switch while Pi is busy ends the server checks, and its
  // resume also waits until Pi is idle (idle-wait.ts:173-181).
  pure val SKIP_WAITS_FOR_IDLE = true
  // F9 fix: a run that ends aborted ends the idle wait (agent_settled with
  // aborted, controller.ts:146-149), also when no wait line heard the key.
  pure val SETTLED_ABORT_ENDS_IDLE_WAIT = true
  // F10 fix: a wait that starts in a run resumes, and a switch in it resumes,
  // only after our agent_settled handler for that run (idle-wait.ts
  // pendingSettle :103-106, settled() :124-128, readyToResume :276-279). Pi makes isIdle() true before
  // the handlers run, so the "settling" gap looks idle.
  pure val WAIT_FOR_OUR_SETTLE = true
  // ---- Wrong /tree fixes (mutants only). ----
  // The F4 fix as first proposed: a session_tree handler only ends the idle
  // wait. Pi moves the leaf before it emits session_tree
  // (agent-session.js:3381-3398, then the emit at :3407-3413), so the closed entry goes to the new branch
  // (round-2 review, F5).
  pure val TREE_ENDS_IDLE_WAIT = false
  // The round-2 fix (round-3 review, F6): a session_before_tree handler ends
  // the idle wait before the leaf moves. Its closed entry is a child of the
  // old leaf, so a /tree back to the old leaf still ends in "open".
  pure val TREE_CLOSES_BEFORE_MOVE = false

  pure val KINDS = Set("ok", "quota", "cloud", "local", "other")
  pure val MODELS = Set("a1", "a2", "oa", "loc")
  // sameScope of core.ts: both anthropic models share one cooldown scope.
  pure def scopeOf(m: str): str = if (m == "a1" or m == "a2") "anthropic" else m

  // ---- Pi session state ----
  // "idle" | "starting" (before the next context event) | "request" |
  // "msgDone" (message_end ran, turn_end not yet) | "waitT" | "waitH" (our
  // turn_end handler awaits a wait) | "post" (agent_end, _handlePostAgentRun) |
  // "settle" (agent_before_settle handlers) | "settling" (the run ended:
  // isIdle() is true, and Pi awaits the agent_settled handlers of extensions
  // that load before ours, AS:685-689).
  var phase: str
  var aborted: bool       // _agentRunAbortRequested and the run's ctx.signal
  var queued: int         // the agent's steering queue
  var settleGo: bool      // our agent_before_settle handler returned continue
  var model: str          // ctx.model
  // ---- Recovery (controller.ts:66-86) ----
  var qPending: str       // pending: "none" | "eligible" | "ineligible"
  var qReady: bool        // ready
  var attempts: int
  var spent: int          // spentMs, in quota-wait units
  var hActive: bool       // active (a hibernation in flight)
  // ---- TransientBackoff (transient.ts:247-259) ----
  var tPending: str       // pending: "none" | "cloud" | "local"
  var tReady: bool
  var tActive: bool
  var streak: int         // streaks["rate-limit"].attempts
  // ---- LocalIdleWait (idle-wait.ts:97-110) and its session entry ----
  var iActive: bool       // active (waiting)
  var entryOpen: bool     // the last local-wait entry on the branch is "open"
  var offOpen: bool       // the same, on the other branch that /tree can go back to
  // The wait has its answer (or a model switch) and waits until Pi is idle
  // (idle-wait.ts:228, :173-181). Its wait line is closed then (:199), so no
  // key reaches it. "none" while the checks go on; else where the answer or
  // the switch came: "run" or "summary" (idleWaitEnds), or "switchRun" or
  // "switchSummary" (modelSelect). Only "none" against the rest changes
  // behavior (the line is open or closed); the other values are for witnesses.
  var iAnsweredIn: str
  // The wait started in a run whose agent_settled has not reached our
  // handler yet (idle-wait.ts:103-106).
  var iNeedsSettle: bool
  var idleEndedBy: str    // ghost: "none" | "user" | "other" | "context" | "settled" | "treeEsc", what ended an idle wait
  // Ghost: "none" | "fork" | "late" | "tree", the last fix path that closed a
  // stale open entry (a witness reads it).
  var staleClosedBy: str
  // ---- /tree with a branch summary (agent-session.js:3261-3420) ----
  // navigateTree awaits the summary (:3331-3343) before it moves the leaf
  // (:3381-3398) and emits session_tree (:3407-3413).
  var treeBusy: bool      // a /tree summary is in progress: the leaf has not moved yet
  var treeKeeps: bool     // the target of that /tree keeps this branch
  var badMove: bool       // ghost: a /tree moved the leaf away under a run
  // ---- Ghosts: only properties and witnesses read them ----
  // A failure of this session waits for its one resume: set when a wait
  // starts for it, cleared by the resume, by any later request, by a run that
  // the user or another extension starts, and by a cancel.
  var owed: bool
  var badResume: bool     // a resume happened with nothing owed
  var lastKind: str
  var resumes: int        // resumes in the trace (witness)
  // Bound counters.
  var requests: int
  var inputs: int
  var selects: int
  var cancels: int
  var reloads: int
  var clones: int
  var navs: int

  val iAnswered = iAnsweredIn != "none"

  action init = all {
    phase' = "idle", aborted' = false, queued' = 0, settleGo' = false, model' = "a1",
    qPending' = "none", qReady' = false, attempts' = 0, spent' = 0, hActive' = false,
    tPending' = "none", tReady' = false, tActive' = false, streak' = 0,
    iActive' = false, entryOpen' = false, idleEndedBy' = "none", iAnsweredIn' = "none", iNeedsSettle' = false,
    owed' = false, badResume' = false, lastKind' = "none", resumes' = 0,
    requests' = 0, inputs' = 0, selects' = 0, cancels' = 0, reloads' = 0, clones' = 0, navs' = 0, offOpen' = false,
    staleClosedBy' = "none", treeBusy' = false, treeKeeps' = false, badMove' = false,
  }

  // ---- Keep helpers ----
  action keepPi = all { phase' = phase, aborted' = aborted, queued' = queued, settleGo' = settleGo, model' = model }
  action keepQ = all { qPending' = qPending, qReady' = qReady, attempts' = attempts, spent' = spent, hActive' = hActive }
  action keepT = all { tPending' = tPending, tReady' = tReady, tActive' = tActive, streak' = streak }
  action keepI = all { iActive' = iActive, entryOpen' = entryOpen, idleEndedBy' = idleEndedBy, iAnsweredIn' = iAnsweredIn, iNeedsSettle' = iNeedsSettle }
  action keepGhost = all { owed' = owed, badResume' = badResume, lastKind' = lastKind, resumes' = resumes }
  action keepBounds = all { requests' = requests, inputs' = inputs, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen, staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove }

  // planWait (core.ts:71-81) with one unit per quota wait.
  val planOk = attempts < MAX_RECOVERIES and spent < BUDGET
  val running = phase != "idle"
  // Pi's isIdle() is false (agent-session.js:1072-1074): a run that has not
  // reached "settling", or a /tree summary.
  val piBusy = (running and phase != "settling") or treeBusy
  // The wait may not resume now (idle-wait.ts readyToResume).
  val waitHolds = (IDLE_WAIT_WAITS_FOR_IDLE and piBusy) or (WAIT_FOR_OUR_SETTLE and iNeedsSettle)

  // ---- A new run: _startRun (AS:1423-1431) emits before_agent_start in
  // _prepareRun (AS:1488). The Recovery handler: controller.ts:167-178.
  // kind: "user" | "other" (a shell job or subagent report) | "resume" (the
  // idle wait's own message).
  // idleBefore and entryBefore: the idle wait and its entry as
  // before_agent_start sees them. The idle wait closes both before it sends
  // its resume (idle-wait.ts:165-187, :234-238).
  action startRun(kind: str, idleBefore: bool, entryBefore: bool): bool = {
    val resumed = kind == "resume"
    val carried = not(resumed) and kind != "user" and idleBefore
    all {
      phase' = "starting", aborted' = false, queued' = queued, settleGo' = false,
      // controller.ts:168
      qPending' = "none", attempts' = 0, spent' = 0, hActive' = hActive,
      // resumed: transient.resume() (transient.ts:295-299); carried:
      // yieldToRun() and resume(); else idleWait.cancel() and transient.reset().
      tPending' = "none", tActive' = tActive,
      qReady' = false, tReady' = false,   // before_agent_start clears ready
      streak' = if (resumed or carried) streak else 0,
      iActive' = if (resumed) idleBefore else false, iAnsweredIn' = "none", iNeedsSettle' = iNeedsSettle,
      // Ghost: which kind of run ended an idle wait (a witness reads it).
      idleEndedBy' = if (not(resumed) and idleBefore) kind else idleEndedBy,
      // cancel() and yieldToRun() record a closed entry (idle-wait.ts:155-162).
      entryOpen' = if (resumed or not(idleBefore)) entryBefore else false,
    }
  }

  // ---- The idle wait's resume: pi.sendMessage(..., { triggerTurn: true })
  // (controller.ts:124). sendCustomMessage steers into an active run
  // (AS:1857-1862), else starts one (AS:1864-1870). A send during agent_settled
  // waits and then starts a run (AS:1865-1867); this model folds that wait.
  action sendResume: bool = all {
    model' = model,
    if (running) all {
      phase' = phase, aborted' = aborted, queued' = queued + 1, settleGo' = settleGo,
      keepQ, tPending' = tPending, tReady' = tReady, tActive' = tActive, streak' = streak,
      iActive' = false, entryOpen' = false, idleEndedBy' = idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = iNeedsSettle,
    } else all {
      startRun("resume", false, false),
    },
    badResume' = (badResume or not(owed)),
    owed' = false, lastKind' = lastKind, resumes' = resumes + 1,
  }

  // ---- Inputs ----

  // A user prompt. While a run is active, the TUI queues it as a steer
  // (IM:2676-2681, AS prompt). When idle, it starts a run.
  action userPrompt: bool = all {
    inputs < MAX_INPUTS,
    not(treeBusy),   // assumed: no input during a /tree summary (README.md, bounds)
    phase != "settling",   // assumed: no input in the short agent_settled gap
    model' = model,
    if (running) all {
      phase' = phase, aborted' = aborted, queued' = queued + 1, settleGo' = settleGo,
      keepQ, keepT, keepI, keepGhost,
    } else all {
      startRun("user", iActive, entryOpen),
      owed' = false, badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    },
    inputs' = inputs + 1, requests' = requests, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // A shell job or subagent report: sendMessage with triggerTurn, which
  // steers into an active run or starts one (AS:1857-1870).
  action otherMessage: bool = all {
    inputs < MAX_INPUTS,
    not(treeBusy),   // assumed: no input during a /tree summary (README.md, bounds)
    phase != "settling",   // assumed: no input in the short agent_settled gap
    model' = model,
    if (running) all {
      phase' = phase, aborted' = aborted, queued' = queued + 1, settleGo' = settleGo,
      keepQ, keepT, keepI, keepGhost,
    } else all {
      startRun("other", iActive, entryOpen),
      owed' = false, badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    },
    inputs' = inputs + 1, requests' = requests, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // ---- The request ----

  // The context event before each request (controller.ts:151-158): it clears
  // both ready flags and ends the idle wait with yieldToRun() (F2 fix): the
  // request carries the task on. Pi emits it for each request of a run, also
  // after agent.continue() (AL:124-128 prepareRequest).
  action context: bool = all {
    phase == "starting",
    requests < MAX_REQUESTS,
    // The loop takes every queued steering message into this request: it
    // polls the queue when it starts (AL:89-90) and before each next turn
    // (AL:114-117), before prepareRequest emits context.
    phase' = "request", aborted' = aborted, queued' = 0, settleGo' = false, model' = model,
    qPending' = qPending, attempts' = attempts, spent' = spent, hActive' = hActive,
    tPending' = tPending, tActive' = tActive, streak' = streak,
    qReady' = false, tReady' = false,   // context clears ready
    // yieldToRun() is cancel(): it writes a closed entry only for a wait that is active (idle-wait.ts:156-160).
    if (CONTEXT_ENDS_IDLE_WAIT) all { iActive' = false, entryOpen' = if (iActive) false else entryOpen, idleEndedBy' = if (iActive) "context" else idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = iNeedsSettle }
    else keepI,
    owed' = false, badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    requests' = requests + 1, inputs' = inputs, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // message_end of the reply (controller.ts:308-339 and transient.ts:333-380).
  // An abort during the request gives stopReason "aborted", which neither
  // backoff takes (transient.ts:340-343, controller.ts:309-313).
  action messageEnd(kind: str): bool = {
    val k = if (aborted) "aborted" else kind
    all {
      phase == "request",
      phase' = "msgDone", aborted' = aborted, queued' = queued, settleGo' = settleGo, model' = model,
      // controller.ts:310, eligible at :335 (inScope: the limit's scope is the selected model's)
      qPending' = if (k == "quota") (if (planOk and scopeOf(model) == "anthropic") "eligible" else "ineligible") else "none",
      attempts' = attempts, spent' = spent, hActive' = hActive,
      // transient.ts:359-379: a wait is planned while the streak has budget (planTransient :89-100).
      tPending' = if (k == "cloud" and streak < MAX_STREAK) "cloud" else if (k == "local") "local" else "none",
      tActive' = tActive,
      qReady' = false, tReady' = false,   // message_end clears ready
      // A good reply ends every streak (transient.ts:340).
      streak' = if (k == "ok") 0 else streak,
      keepI,
      owed' = owed, badResume' = badResume, lastKind' = k, resumes' = resumes,
      keepBounds,
    }
  }

  // Our turn_end handler up to its first await (controller.ts:383-398,
  // transient.ts:382-399, controller.ts:354-361). Pi awaits it inside
  // finishTurn before turn_end and agent_end (AL:148-158, AS:507-523).
  action turnEnd: bool = {
    val candidate = qPending
    val transientWait = tPending != "none" and not(aborted)
    all {
      phase == "msgDone",
      qPending' = "none", tPending' = "none",
      aborted' = aborted, queued' = queued, settleGo' = settleGo, model' = model,
      qReady' = qReady, spent' = spent,
      tReady' = tReady, streak' = streak,
      if (transientWait and tPending == "local") all {
        // handedToIdle (transient.ts:444-450) -> LocalIdleWait.start: stop() an
        // older wait with no record, write the open entry (idle-wait.ts:116-122).
        // The run ends; the idle wait goes on outside it.
        phase' = "post", tActive' = tActive, iActive' = true, entryOpen' = true, idleEndedBy' = idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = true,
        attempts' = attempts, hActive' = hActive, owed' = true,
      } else if (transientWait) all {
        // The in-run wait starts (transient.ts:400-426).
        phase' = "waitT", tActive' = true, keepI, attempts' = attempts, hActive' = hActive, owed' = true,
      } else if (candidate == "eligible" and lastKind == "quota"
                 and planOk
                 and not(aborted) and scopeOf(model) == "anthropic") all {
        // hibernate up to its await (controller.ts:354-370).
        phase' = "waitH", hActive' = true, attempts' = attempts + 1, tActive' = tActive, keepI, owed' = true,
      } else all {
        phase' = "post", tActive' = tActive, keepI, attempts' = attempts, hActive' = hActive, owed' = owed,
      },
      badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
      keepBounds,
    }
  }

  // The transient wait's timer ends (transient.ts:427-441): the streak grows
  // and ready is set. agent_before_settle consumes it.
  action transientTimer: bool = all {
    phase == "waitT",
    tActive,
    phase' = "post", aborted' = aborted, queued' = queued, settleGo' = settleGo, model' = model,
    keepQ,
    tPending' = tPending, tActive' = false, tReady' = true, streak' = streak + 1,
    keepI, keepGhost, keepBounds,
  }

  // The hibernation's timer ends (controller.ts:372-381): spentMs grows and
  // ready is set, unless the wait was cancelled, the run aborted, a session
  // boundary moved the generation, or the model left the scope.
  action hibernateTimer: bool = all {
    phase == "waitH",
    hActive,
    val resume = not(aborted) and scopeOf(model) == "anthropic"
    all {
      phase' = "post", aborted' = aborted, queued' = queued, settleGo' = settleGo, model' = model,
      qPending' = qPending, attempts' = attempts, hActive' = false,
      qReady' = if (resume) true else qReady,
      spent' = if (resume) spent + 1 else spent,
    },
    keepT, keepI, keepGhost, keepBounds,
  }

  // ---- After turn_end: agent_end, then _handlePostAgentRun (AS:1531-1561)
  // and the loop of _startRun (AS:1440-1460). An abort ends the run; queued
  // messages continue it with agent.continue() and no agent_before_settle;
  // else agent_before_settle runs. Our handler: controller.ts:400-406.
  action postRun: bool = all {
    phase == "post",
    if (aborted) all {
      // The run ends: Pi emits agent_settled (ourSettled ends the wait).
      phase' = "settling", queued' = queued, settleGo' = false, keepQ, keepT, keepGhost, keepI,
    } else if (queued > 0) all {
      // agent.continue() drains the steering queue (AG:254-276, AL:89-90).
      phase' = "starting", queued' = 0, settleGo' = false, keepQ, keepT, keepGhost, keepI,
    } else all {
      // beforeSettle consumes both flags (controller.ts:400-406).
      val go = qReady or tReady
      all {
        phase' = "settle", queued' = queued, settleGo' = go,
        qPending' = qPending, qReady' = false, attempts' = attempts, spent' = spent, hActive' = hActive,
        tPending' = tPending, tReady' = false, tActive' = tActive, streak' = streak,
        badResume' = (badResume or (go and not(owed))),
        owed' = if (go) false else owed,
        lastKind' = lastKind, resumes' = if (go) resumes + 1 else resumes,
        keepI,
      }
    },
    aborted' = aborted, model' = model, keepBounds,
  }

  // The end of _runBeforeSettleBoundary (AS:1566-1590): an abort during the
  // handlers stops the run; continue when a handler asked or messages wait.
  // Then agent_settled ends the run (AS:1461-1468, AS:683-705).
  action settleEnd(otherGo: bool): bool = all {
    phase == "settle",
    otherGo implies OTHER_EXTENSION_CONTINUES,
    val go = not(aborted) and (settleGo or queued > 0 or otherGo)
    all {
      phase' = if (go) "starting" else "settling",
      queued' = if (go) 0 else queued,
    },
    aborted' = aborted, settleGo' = false, model' = model,
    keepQ, keepT, keepI, keepGhost, keepBounds,
  }

  // Our agent_settled handler (controller.ts:146-149, idle-wait.ts:124-128).
  // An aborted run ends the idle wait (F9 fix), also when no wait line heard
  // the key; any end lets a wait from the run resume (F10 fix).
  action ourSettled: bool = all {
    phase == "settling",
    phase' = "idle", aborted' = aborted, queued' = queued, settleGo' = false, model' = model,
    keepQ, keepT, keepGhost, keepBounds,
    if (SETTLED_ABORT_ENDS_IDLE_WAIT and aborted) all {
      iActive' = false, entryOpen' = if (iActive) false else entryOpen,
      idleEndedBy' = if (iActive) "settled" else idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = false,
    } else all {
      iActive' = iActive, entryOpen' = entryOpen, idleEndedBy' = idleEndedBy, iAnsweredIn' = iAnsweredIn, iNeedsSettle' = false,
    },
  }

  // ---- The idle wait ends: the server answered, or the 10 min timer ran
  // out (idle-wait.ts:200-239). It closes its entry, then resumes. With the
  // F7 fix it first waits until Pi is idle (idle-wait.ts:233): while a run or
  // a /tree summary goes on, the step only marks the wait answered, and it checks
  // again later (one more idleWaitEnds step).
  action idleWaitEnds: bool = all {
    iActive,
    if (waitHolds) all {
      keepPi, keepQ, keepT, keepGhost,
      iActive' = iActive, entryOpen' = entryOpen, idleEndedBy' = idleEndedBy,
      iAnsweredIn' = if (iAnswered) iAnsweredIn else if (treeBusy) "summary" else "run", iNeedsSettle' = iNeedsSettle,
    } else sendResume,
    keepBounds,
  }

  // ---- Model switch (controller.ts:159-165). setModel has no streaming
  // guard (AS:2008-2024), so it can come at any time.
  action modelSelect(m: str): bool = all {
    selects < MAX_SELECTS,
    m != model,
    // A hibernation of another scope is cancelled: Recovery.cancel() aborts
    // the wait and the run (controller.ts:341-346). In the TUI, ctx.abort()
    // clears the queues first (IM:1478-1480, AS:2819-2824).
    val leftScope = hActive and scopeOf(m) != "anthropic"
    val cancelH = leftScope
    // transient.skip() ends the wait now and resumes (transient.ts:328, :432-455).
    val skipT = tActive and phase == "waitT"
    // idleWait.skip(): a wait for another model ends and resumes
    // (idle-wait.ts:165-187). While Pi is busy (a run or a /tree summary), the
    // checks end and the resume waits until Pi is idle (F8 fix, :173-181); a
    // later idleWaitEnds step sends it.
    val skipI = iActive and m != "loc"
    val skipNow = skipI and not(SKIP_WAITS_FOR_IDLE and waitHolds)
    all {
      if (skipI and not(skipNow)) all {
        phase' = phase, aborted' = aborted, queued' = queued, settleGo' = settleGo, keepQ, keepT,
        iActive' = iActive, entryOpen' = entryOpen, idleEndedBy' = idleEndedBy, iAnsweredIn' = if (treeBusy) "switchSummary" else "switchRun", iNeedsSettle' = iNeedsSettle,
        badResume' = badResume, owed' = owed, resumes' = resumes,
      } else if (skipNow) all {
        // The resume of skip() happens after the transient bookkeeping, but
        // in the same segment.
        if (running) all {
          queued' = (if (cancelH) 0 else queued) + 1,
          phase' = if (cancelH or skipT) "post" else phase,
          aborted' = (aborted or cancelH), settleGo' = settleGo,
          qPending' = if (cancelH) "none" else qPending, qReady' = if (cancelH) false else qReady,
          attempts' = attempts, spent' = spent, hActive' = if (cancelH) false else hActive,
          tPending' = if (cancelH) "none" else tPending,
          tReady' = if (cancelH) false else if (skipT) true else tReady,
          tActive' = if (skipT) false else tActive,
          streak' = if (skipT) streak + 1 else streak,
          iActive' = false, entryOpen' = false, idleEndedBy' = idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = iNeedsSettle,
        } else all {
          startRun("resume", false, false),
        },
        badResume' = (badResume or not(owed)),
        owed' = false,
        resumes' = resumes + 1,
      } else all {
        phase' = if (cancelH or skipT) "post" else phase,
        aborted' = (aborted or cancelH),
        queued' = if (cancelH) 0 else queued, settleGo' = settleGo,
        qPending' = if (cancelH) "none" else qPending, qReady' = if (cancelH) false else qReady,
        attempts' = attempts, spent' = spent, hActive' = if (cancelH) false else hActive,
        tPending' = if (cancelH) "none" else tPending,
        tReady' = if (cancelH) false else if (skipT) true else tReady,
        tActive' = if (skipT) false else tActive,
        streak' = if (skipT) streak + 1 else streak,
        keepI,
        // Ghost: leaving the limit's scope ends what the hibernation owes.
        badResume' = badResume, owed' = if (leftScope) false else owed, resumes' = resumes,
      },
      model' = m,
    },
    lastKind' = lastKind,
    selects' = selects + 1, requests' = requests, inputs' = inputs, cancels' = cancels, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // ---- Esc. While a run is active, the wait lines listen first
  // (wait.ts:51-57): the transient line calls transient.cancel(), the
  // hibernation line Recovery.cancel(), the idle line idleWait.cancel() (with
  // an empty editor). Then Pi's onEscape clears the queues and aborts
  // (IM:2377-2379, IM:3852-3869, AS:1971-1981). While idle, only the idle
  // line acts (controller.ts:60-63, idle-wait.ts:155-162).
  action esc: bool = all {
    cancels < MAX_CANCELS,
    not(treeBusy),   // Esc during a /tree summary is treeAbort(true)
    phase != "settling",   // assumed: no Esc in the short agent_settled gap
    running or iActive,
    if (running) all {
      phase' = if (phase == "waitT" or phase == "waitH") "post" else phase,
      aborted' = true, queued' = 0, settleGo' = settleGo,
    } else all {
      phase' = phase, aborted' = aborted, queued' = queued, settleGo' = settleGo,
    },
    model' = model,
    qPending' = if (hActive) "none" else qPending, qReady' = if (hActive) false else qReady,
    attempts' = attempts, spent' = spent, hActive' = false,
    tPending' = if (tActive or hActive) "none" else tPending,
    tReady' = if (tActive or hActive) false else tReady,
    tActive' = false, streak' = streak,
    // The idle line hears Esc only while it is open: not after the answer
    // or a model switch (idle-wait.ts:224). Pi's Esc while idle does nothing.
    iActive' = (iActive and iAnswered), entryOpen' = if (iActive and not(iAnswered)) false else entryOpen,
    idleEndedBy' = idleEndedBy, iAnsweredIn' = if (iActive) iAnsweredIn else "none", iNeedsSettle' = iNeedsSettle,
    owed' = if (running or (iActive and not(iAnswered))) false else owed,
    badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    cancels' = cancels + 1, requests' = requests, inputs' = inputs, selects' = selects, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // /rate-limit-recovery cancel (controller.ts:410). Extension commands run
  // at once, also while a run is active (AS:1636-1644). Recovery.cancel()
  // (controller.ts:341-346) aborts the run only through a hibernation's ctx.
  action cancelCommand: bool = all {
    cancels < MAX_CANCELS,
    // Also during a /tree summary: extension commands run then
    // (interactive-mode.js:2665-2669).
    phase != "settling",   // assumed: no command in the short agent_settled gap
    phase' = if (phase == "waitT" or phase == "waitH") "post" else phase,
    aborted' = (aborted or hActive), queued' = if (hActive) 0 else queued, settleGo' = settleGo, model' = model,
    qPending' = "none", qReady' = false, attempts' = attempts, spent' = spent, hActive' = false,
    tPending' = "none", tReady' = false, tActive' = false, streak' = streak,
    iActive' = false, entryOpen' = if (iActive) false else entryOpen, idleEndedBy' = idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = iNeedsSettle,
    owed' = false, badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    cancels' = cancels + 1, requests' = requests, inputs' = inputs, selects' = selects, reloads' = reloads, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // ---- /reload. The TUI refuses it while a run is active (IM:5328-5332).
  // session_shutdown of the old module (controller.ts:193): idleWait.stop(true)
  // keeps the entry open. A new Recovery, then session_start(reload)
  // (controller.ts:179-185, AS:2998-3030): restoreIdleWait restores an open
  // entry younger than 48 h (controller.ts:201-213). The model assumes it is.
  action reload: bool = all {
    reloads < MAX_RELOADS,
    not(running), not(treeBusy),
    phase' = phase, aborted' = false, queued' = queued, settleGo' = false, model' = model,
    qPending' = "none", qReady' = false, attempts' = 0, spent' = 0, hActive' = false,
    tPending' = "none", tReady' = false, tActive' = false, streak' = 0,
    // stop(true) writes an open entry for a wait that is active (idle-wait.ts:193-198).
    iActive' = (entryOpen or iActive), entryOpen' = (entryOpen or iActive), idleEndedBy' = idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = false,
    keepGhost,
    reloads' = reloads + 1, requests' = requests, inputs' = inputs, selects' = selects, cancels' = cancels, clones' = clones, navs' = navs, offOpen' = offOpen,
    staleClosedBy' = staleClosedBy, treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // ---- /clone while idle: a new session with a copy of the branch
  // (ASR:174-235). session_start(fork) restores nothing (controller.ts:183),
  // so it closes a copied open entry (F1 fix, controller.ts:184-185).
  // The failure belongs to the old session, so nothing is owed in the new one.
  action clone: bool = all {
    clones < MAX_CLONES,
    not(running), not(treeBusy),
    phase' = phase, aborted' = false, queued' = queued, settleGo' = false, model' = model,
    qPending' = "none", qReady' = false, attempts' = 0, spent' = 0, hActive' = false,
    tPending' = "none", tReady' = false, tActive' = false, streak' = 0,
    iActive' = false, idleEndedBy' = idleEndedBy, iAnsweredIn' = "none", iNeedsSettle' = iNeedsSettle,
    entryOpen' = (CLONE_COPIES_ENTRIES and entryOpen and not(START_CLOSES_STALE_ENTRY)),
    owed' = false, badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    clones' = clones + 1, requests' = requests, inputs' = inputs, selects' = selects, cancels' = cancels, reloads' = reloads, navs' = navs, offOpen' = false,
    staleClosedBy' = if (CLONE_COPIES_ENTRIES and entryOpen and START_CLOSES_STALE_ENTRY) "fork" else staleClosedBy,
    treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // ---- The user leaves the session while idle and comes back: /resume away
  // and back (ASR newSession, switchSession) or a new `pi --continue`.
  // session_shutdown of the old module: idleWait.stop(true) keeps the entry
  // open (controller.ts:193). session_start(resume) (controller.ts:179-185):
  // restoreIdleWait with RESTART_RESTORE_MAX_AGE_MS, 10 min (idle-wait.ts:20).
  // late: the user came back after that limit. openWait refuses the entry
  // (idle-wait.ts:73-74), so session_start closes it (F3 fix,
  // controller.ts:184-185). The code gives the failure up on purpose, so no
  // resume is owed after a late return.
  action leave(late: bool): bool = {
    // stop(true) writes an open entry for a wait that is active (idle-wait.ts:193-198).
    val open = entryOpen or iActive
    all {
      navs < MAX_NAVS,
      not(running), not(treeBusy),
      phase' = phase, aborted' = false, queued' = queued, settleGo' = false, model' = model,
      qPending' = "none", qReady' = false, attempts' = 0, spent' = 0, hActive' = false,
      tPending' = "none", tReady' = false, tActive' = false, streak' = 0,
      iActive' = (open and not(late)), iAnsweredIn' = "none", iNeedsSettle' = false,
      entryOpen' = (open and not(late and START_CLOSES_STALE_ENTRY)),
      idleEndedBy' = idleEndedBy,
      owed' = (owed and not(late)), badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
      navs' = navs + 1, offOpen' = offOpen, requests' = requests, inputs' = inputs, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones,
      staleClosedBy' = if (open and late and START_CLOSES_STALE_ENTRY) "late" else staleClosedBy,
      treeBusy' = treeBusy, treeKeeps' = treeKeeps, badMove' = badMove,
    }
  }

  // ---- /tree: AgentSession.navigateTree. Pi refuses it while a run streams
  // (agent-session.js:3262-3264), and the TUI aborts only a run that is
  // active (IM:4645-4650). Our session_tree handler (controller.ts:187-192)
  // ends the idle wait and closes a stale open entry at the new leaf (F4 and
  // F5 fix).
  // The model holds two branches: this one and one other.
  // keepsEntry: the move stays on this branch (the failure and its entry stay).
  // Else the user goes to the other branch: at first a point before the
  // failure, later back. Pi moves the leaf, then emits session_tree
  // (agent-session.js:3381-3398, :3407-3413), so an entry that a session_tree handler
  // writes goes to the new branch. No resume is owed after a move away.
  // moveLeaf is the move and our session_tree handler. tree() is a /tree with
  // no summary (one segment). treeBegin, treeEnd and treeAbort are a /tree
  // with a summary: Pi awaits the summary between them (:3331-3343).
  action moveLeaf(keepsEntry: bool, navsAfter: int): bool = {
    // Each fix ends the wait. cancel() writes a closed entry only for a wait
    // that is active (idle-wait.ts:157-160). TREE_ENDS_IDLE_WAIT writes it at
    // the new leaf. TREE_CLOSES_BEFORE_MOVE writes it under the old leaf,
    // which neither path sees (round-3 review; the model folds the
    // session_before_tree handler into the move). TREE_CLOSES_ON_ARRIVAL also
    // closes a stale open entry on the new branch.
    val ends = TREE_CLOSES_BEFORE_MOVE or TREE_ENDS_IDLE_WAIT or TREE_CLOSES_ON_ARRIVAL
    val target = if (keepsEntry) entryOpen else offOpen
    all {
      keepPi, keepQ, keepT,
      iActive' = (iActive and not(ends)), iAnsweredIn' = if (ends) "none" else iAnsweredIn, iNeedsSettle' = iNeedsSettle,
      entryOpen' = if (TREE_CLOSES_ON_ARRIVAL) false else (target and not(TREE_ENDS_IDLE_WAIT and iActive)),
      offOpen' = if (keepsEntry) offOpen else entryOpen,
      idleEndedBy' = idleEndedBy,
      owed' = (owed and keepsEntry), badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
      navs' = navsAfter, requests' = requests, inputs' = inputs, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones,
      // Ghost: the arrival closed an open entry that no wait was behind.
      staleClosedBy' = if (TREE_CLOSES_ON_ARRIVAL and target and not(iActive)) "tree" else staleClosedBy,
    }
  }

  action tree(keepsEntry: bool): bool = all {
    navs < MAX_NAVS,
    not(running), not(treeBusy),
    moveLeaf(keepsEntry, navs + 1),
    treeBusy' = false, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // session_before_tree, then the summary request starts (agent-session.js:3290-3343).
  action treeBegin(keepsEntry: bool): bool = all {
    navs < MAX_NAVS,
    not(running), not(treeBusy),
    keepPi, keepQ, keepT, keepI, keepGhost,
    requests' = requests, inputs' = inputs, selects' = selects, cancels' = cancels, reloads' = reloads, clones' = clones,
    navs' = navs + 1, offOpen' = offOpen, staleClosedBy' = staleClosedBy,
    treeBusy' = true, treeKeeps' = keepsEntry, badMove' = badMove,
  }

  // The summary is done: Pi moves the leaf with no streaming check, so a run
  // that started during the summary goes on, on the new branch (F7).
  action treeEnd: bool = all {
    treeBusy,
    moveLeaf(treeKeeps, navs),
    treeBusy' = false, treeKeeps' = treeKeeps,
    badMove' = (badMove or (running and not(treeKeeps))),
  }

  // Esc during the summary (byEsc), a session_before_tree handler that
  // cancels, or a failed summary: the leaf does not move
  // (agent-session.js:3309-3311, :3344-3349). Esc aborts the summary
  // (interactive-mode.js:4659-4661), and an idle wait line that is still open
  // hears it too and cancels the wait (wait.ts:52-57). No run is active, so
  // no other wait is. MAX_NAVS bounds these Esc presses, so they do not use
  // MAX_CANCELS.
  action treeAbort(byEsc: bool): bool = all {
    treeBusy,
    val lineHears = byEsc and iActive and not(iAnswered)
    all {
      iActive' = (iActive and not(lineHears)), entryOpen' = (entryOpen and not(lineHears)),
      idleEndedBy' = if (lineHears) "treeEsc" else idleEndedBy, iAnsweredIn' = iAnsweredIn, iNeedsSettle' = iNeedsSettle,
      owed' = (owed and not(lineHears)), badResume' = badResume, lastKind' = lastKind, resumes' = resumes,
    },
    keepPi, keepQ, keepT,
    cancels' = cancels,
    requests' = requests, inputs' = inputs, selects' = selects, reloads' = reloads, clones' = clones,
    navs' = navs, offOpen' = offOpen, staleClosedBy' = staleClosedBy,
    treeBusy' = false, treeKeeps' = treeKeeps, badMove' = badMove,
  }

  // Nothing more happens: keeps TLC from reporting a deadlock at the bounds.
  action stutter: bool = all {
    keepPi, keepQ, keepT, keepI, keepGhost, keepBounds,
  }

  action step = any {
    userPrompt,
    otherMessage,
    context,
    nondet kind = KINDS.oneOf()
    messageEnd(kind),
    turnEnd,
    transientTimer,
    hibernateTimer,
    postRun,
    nondet otherGo = Set(true, false).oneOf()
    settleEnd(otherGo),
    ourSettled,
    idleWaitEnds,
    nondet m = MODELS.oneOf()
    modelSelect(m),
    esc,
    cancelCommand,
    reload,
    clone,
    nondet late = Set(true, false).oneOf()
    leave(late),
    nondet keepsEntry = Set(true, false).oneOf()
    tree(keepsEntry),
    nondet summaryKeeps = Set(true, false).oneOf()
    treeBegin(summaryKeeps),
    treeEnd,
    nondet abortByEsc = Set(true, false).oneOf()
    treeAbort(abortByEsc),
    stutter,
  }

  // ---- Properties ----

  // At most one wait at a time: hibernation, the in-run backoff and the idle wait.
  val oneWait = (if (hActive) 1 else 0) + (if (tActive) 1 else 0) + (if (iActive) 1 else 0) <= 1

  // A resume (agent_before_settle continue, or the idle wait's message) only
  // for a failure of this session that nothing else carried on, cancelled or
  // resumed before.
  val resumeOwed = not(badResume)

  // The attempt and wait budgets of hibernation and of the transient streak.
  val withinBudgets = attempts <= MAX_RECOVERIES and spent <= BUDGET and streak <= MAX_STREAK

  // An open entry on the branch always has a live wait behind it while the
  // session is open: no wait is left for a later reload to start.
  val openEntryHasWait = entryOpen implies iActive

  // A /tree does not move the leaf away under a run (F7). No input comes
  // during a /tree summary in the model, so only our resume can start one.
  val resumeStaysOnBranch = not(badMove)

  // ---- Witnesses (false in a rare state; traces reach it) ----
  val witnessNoHibernateResume = not(qReady)
  val witnessNoTransientResume = not(tReady)
  val witnessNoAttemptCap = attempts < MAX_RECOVERIES
  val witnessNoStreakCap = streak < MAX_STREAK
  val witnessNoRestore = not(reloads > 0 and iActive)
  val witnessNoUserEndsIdle = idleEndedBy != "user"
  val witnessNoOtherEndsIdle = idleEndedBy != "other"
  // A request of a continued run ended the idle wait (the F2 path).
  val witnessNoContextEndsIdle = idleEndedBy != "context"
  // /tree left an open entry on the other branch (the first half of F5).
  val witnessNoOffOpen = not(offOpen)
  // session_start closed a stale open entry: in a clone (F1), after a late return (F3).
  val witnessNoForkClose = staleClosedBy != "fork"
  val witnessNoLateClose = staleClosedBy != "late"
  // A /tree arrival closed a stale open entry (the F5 and F6 paths).
  val witnessNoTreeClose = staleClosedBy != "tree"
  // The server answered during a /tree summary (the F7 path).
  val witnessNoSummaryAnswer = not(treeBusy and iActive and iAnsweredIn == "summary")
  // A model switch during a /tree summary, with the wait going on (the F8 path).
  val witnessNoSummarySwitch = not(treeBusy and iActive and iAnsweredIn == "switchSummary")
  // The wait has its answer while the failed run is still active (the F9 path).
  val witnessNoRunAnswer = not(running and iActive and iAnsweredIn == "run")
  // The wait has its answer in the agent_settled gap, where Pi looks idle (the F10 path).
  val witnessNoSettleGap = not(phase == "settling" and iActive and iAnswered)
  // The aborted run's agent_settled ended the wait (the F9 fix).
  val witnessNoSettledEnds = idleEndedBy != "settled"
  // An Esc during a /tree summary cancelled the open wait.
  val witnessNoTreeEsc = idleEndedBy != "treeEsc"
  // An Esc between message_end and turn_end of a failure that a wait would take.
  val witnessNoAbortBeforeTurnEnd = not(phase == "msgDone" and aborted and tPending != "none")
  // A model switch out of scope cancelled a hibernation: no Esc or cancel command came.
  val witnessNoScopeCancel = not(aborted and attempts > 0 and scopeOf(model) != "anthropic" and cancels == 0)

  val safety = oneWait and resumeOwed and withinBudgets and openEntryHasWait and resumeStaysOnBranch
}
