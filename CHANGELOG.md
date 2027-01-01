# Changelog

Versioning rules are in [CONTRIBUTING.md](CONTRIBUTING.md#versioning).

## 0.56.6 - 2027-01-01

### Fixed

- A subagent's report, or the end of a shell job, that came in the second in
  which Pi restarted for an update could be left without a turn, and the session
  then stood still. Such a message now goes into the session at once, and the
  restarted Pi starts one turn for all of them. When the session file cannot be
  written, the sender keeps the message and gives it to the next Pi.
- One shell job whose record could not be read made the restarted Pi refuse all
  jobs of the session. It now takes over the others and names that job. Records
  from 0.56.5 and before, whose end time can have decimals, are read.
- A session that closed while the disk was full could lose messages that
  subagents had sent to it. It now tries once more to put them in the session.

## 0.56.5 - 2026-12-30

### Added

- `message` also reaches other sessions, channels and threads when an extension
  that knows them is loaded, such as Postbox. Agents then have one tool to talk to
  every agent. Each subagent takes a message of its own. When a session has the
  name of a subagent, nothing is sent, and the error gives both exact names
  (`team:scout` and the address of the session). When Postbox cannot say within
  2 seconds who has the name, it means the subagent. `to` can be a list for the
  other places. A wrong name sends nothing and gives the names near it. A subagent and a `pi -p` run can post there, but
  get no answer, and their tool says so. Other extensions can join through two
  events, `message:route` and `message:host`. See
  [lib/message-route.ts](lib/message-route.ts). The closed row of a message
  starts with a problem: a name that nobody has now, an agent that did not wake,
  or an error, and it says if a part of the message can be there.

### Changed

- A swarm worker on a message board has the tool `message({ text, to })` in place
  of `post({ text, to })`. It still reaches only its board.
- The tab and the tool rows know Postbox's new tools `publish` and
  `postbox_read`. A form that waits for you shows in the tab as before.

### Fixed

- The tab's "A form waits for your answer" goes away when your answer arrives
  through Postbox. Postbox sends answers as its own messages now, and the tab
  only knew the older form.
- After the chat told a frozen session to restart Pi, the footer could still
  say "/reload" for up to 15 seconds, and in a session without a file it kept
  saying so. Both now give the same advice at once.

## 0.56.4 - 2026-12-29

### Added

- `/deepen [task]`: the model names the crux of a task and agrees on it with
  you, then goes deep into the raw material before it builds. The idea is
  from [Hari's post](https://x.com/HarivanshRathi/status/2137771350358155461).
- Skill `empirical-research` by Dan McAteer (MIT): decides "should we do X?"
  from evidence, with a small budget of checks and an attempt to reverse its
  own verdict.
- In the terminal, a session on an old version says so once in the chat when
  Pi's own work or garbage collection stopped it for 20 seconds or more within
  10 minutes. It names the version that is ready and how to get it. Before, only
  the footer knew.
- Each line of `loop-stall.log` ends with the session ID.

### Fixed

- A session with thousands of tool results opens fast again. Pi did not answer
  for 130 seconds when a session with 21,000 results opened, and again at each
  compaction, because folded mode copied its whole list for each result.
- The footer showed an update notice as "Pi 1.11.… it" when it was narrow. It
  now shows "update: restart Pi" or "update: /reload", or only the last part.
- An update notice says "restart Pi" when files of a loaded package changed on
  disk. It said "/reload", which would mix old and new files.
- A long link that `pull_link` saves to a file no longer stops Pi while the
  file is written and old files are removed.
- Cache Compaction no longer reads the whole list of request hashes again for
  each notice that it leaves out of a request.
- A session that is opened again and again in one Pi process no longer adds an
  editor layer each time.
- Status Plus no longer copies the counts of all command chains for each frame.
- `tool_feedback` keeps its limit of records per session also when the log is
  larger than 4 MiB.

## 0.56.3 - 2026-12-29

### Added

- Swarm writers can have a check: `check: "npm test"` in `agent()` runs that
  command in the writer's worktree when it ends, and `fixUntilPass` (0 to 5)
  sends a failure back to it. The call gives the reply only when the last check
  passed. Otherwise it gives `null`, or with `details: true` the exit code and
  the output without the reply. `/swarm` and the report say how each check
  ended. A resume reuses a writer's result only when its check passed. See
  [docs/swarm.md](docs/swarm.md#writers-with-a-check).
- `shell: true` now also works for a swarm writer, for its own test runs. Its
  shell and its check run in a sandbox with no network that can write only the
  worktree and a private `/tmp`. This needs Linux with bwrap. Without it, such a
  call is refused.
- Subagents: `HOST_VERSION` is now 20 because an agent record can store a swarm
  writer's shell. On the first `/reload` to this version, Pi interrupts running
  children and resumes them by default.

### Fixed

- Security: a read-only subagent or swarm worker on an Antigravity model is now
  read-only. Google's agent `agy` runs its own shell and edit tools, so
  `readOnly` did not hold it back. Its whole process now runs in a sandbox:
  files are read-only, your logins are hidden, and only its own conversation
  folders keep changes. This needs Linux with bwrap 0.11 or newer and a
  version of pi-antigravity-thin-client that supports it. Without them, the
  subagent is refused with a message that says what to do. See
  [docs/security.md](docs/security.md#children-on-antigravity-models).
- Security: a subagent that writes on an Antigravity model now works in its own
  folder. `agy` ran in the main session's folder, so a subagent in a worktree
  changed your checkout. Each subagent now has an `agy` process of its own, and
  one in a worktree can't write into the checkout that the worktree came from.
  This needs the same version of pi-antigravity-thin-client. `agy` does not follow
  a `tools` list, so a list without `bash`, `edit` or `write` is refused on these
  models, and so is a swarm worker that writes.
- A subagent on an Antigravity model goes on by itself after a `/reload`, in the same
  conversation. Its run failed before, and a finished subagent could not take a new
  message. This needs the same version of pi-antigravity-thin-client. When the reload
  comes before the subagent read its last message, its run fails: start a new one.
- Security: read-only shells and swarm workers can no longer read the login file
  of Antigravity (`~/.gemini/antigravity-cli/antigravity-oauth-token`).
- Web search answers "0 results" again for a search with no match. Kagi had
  changed the text of that page, and each such search failed as an error.
- A GitHub link is read from its public page when GitHub's API refuses more
  calls from this machine. No sign-in is needed.
- Automatic updates: when a start fails, its timers end too.
- The log of screen stalls keeps each line when two Pi processes rotate it at the
  same time.
- Subagents: after a run that failed, the check of the next run always runs. A
  stop ends the check of a run that a message started right after another stop.

## 0.56.2 - 2026-12-29

### Added

- Message boards for swarm workers: pass `board: "name"` to `agent()` so workers
  in one run can share notes while they work. Each worker gets a
  `post({ text, to })` tool, and teammates receive new posts after their current
  tool call. A worker can post until its first final reply. Scripts read posts
  with `posts("name")`, `/swarm` shows them under `m`, and resumes restore posts
  from reused agents. Calls without `board` keep their previous behavior and
  prompt. See [docs/swarm.md](docs/swarm.md#message-boards) for when to use a
  board.
- Subagents: `HOST_VERSION` is now 19 because an agent record can store a
  message board ID. On the first `/reload` to this version, Pi interrupts
  running children and resumes them by default.

- `/skill:delegate-brief`: helps a model write short briefs for workers and
  neutral prompts for reviewers. Its `lint-brief.mjs` checks a brief before you
  send it.

### Changed

- `/skill:search-swarm` describes a bracket for cheap models: four workers, two
  judges that compare pairs, a final judge and one review by another model.
- `/skill:search-swarm` can start each approach from rare parts of the task's
  own material (Stage 0), so that the approaches differ more.

### Fixed

- Long sessions no longer stop the screen. In folded mode each frame went
  through the whole transcript: 3 ms at 1,000 rows, 115 ms at 40,000. The fold
  plan and the lines before the first change are now kept between frames. In a
  replay of a session with 45,000 entries the median delay went from 126 ms to
  10 ms.
- The pause at the end of each turn in a long session is shorter. Pi rebuilds
  the whole conversation after each extension that listens for the end of a
  turn, and seven parts of this package now share one listener.
- Subagents again retry 8 times over about 8.6 minutes when a provider is
  overloaded. A read of their settings had left 3 tries in about 14 seconds.
- Cache compaction does no work over the whole session for a provider whose
  requests it cannot replay, and the message for a read link keeps its lines.
- Security: link reading closes a way past its proxy, limits what it unpacks and
  asks for a token at its guard proxy. `session_log` reads a project's settings
  only when the project is trusted. Downloads, limit polls and logs have a size
  limit.
- Subagents and swarms: closes races between the end of a subagent and its
  takeover, and an agent of a swarm that the user stopped does not start again.
- A cancelled compaction no longer leaves its state in the tab status or the
  phase row.

## 0.56.1 - 2026-12-28

### Fixed

- README preview image metadata: re-rendered `.github/preview/pi-extras@2x.webp`
  and updated `.github/preview/meta.json` to `0.56.1` using the committed
  `scripts/preview/frame.ansi` so the package contract test passes on `0.56.x`.

## 0.56.0 - 2026-12-28

### Added

- Unified motion system (`feat/motion-system-r2`): all terminal animations now
  share one held real-time clock (`60`, `120`, `240`, or `480 ms` tiers,
  `SLIP_TIER = 2` under load), one `480 ms` beat, and distinct motion across 14
  states without mid-frame flips or backward steps when Pi's main thread stalls.

### Fixed

- Link-context SSRF and media guard hardening: enforces strict host allowlists
  and private-IP checks across HTTP fetches, browser navigation, DNS resolution,
  and media downloads, and restricts FFmpeg to local file protocols.
- Subagent VM and public-repository isolation: hardens subagent workspace and
  path boundaries, enforces explicit GitHub repository validation in
  `public-repos.ts`, and fixes host-guard path handling.
- Auto-update supply-chain hardening: adds `--ignore-scripts`, `--no-audit`,
  `--no-fund`, and `--allow-git=none` to npm installs, rejects staging `.npmrc`
  and symlink targets, isolates install environments, enforces CSPRNG tokens in
  `launcher.sh`, and forwards resolved `min-release-age` settings.
- CI test runner environment: preserves external CI markers (`GITHUB_ACTIONS`,
  `CI`) in `scripts/test.mjs` so `tests/fix-guards.test.ts` runs accurately in
  GitHub Actions.
- Skills and prompts documentation: aligned 19 skill and prompt guides with live
  code behavior, verified cross-links, and tightened technical prose.

## 0.55.2 - 2026-12-28

### Added

- Limit history: Pi keeps the percent of each limit window over time, in
  `~/.local/state/pi-extras/limit-history.jsonl` on this machine. Before, only
  the newest reading stayed, so an early reset was gone at the next poll. The
  `usage` report now lists `earlyResets`, the windows that reset before they
  were due in the last 7 days. `history: true`, or `/usage history`, lists
  those of the last 30 days, and adds the peak percent of these days and the
  points used in the last 24 hours. See Limit history in the README.
- Fireworks Nexus limits: `status-plus` and `usage-guard` now read Fireworks
  Nexus `5h` and weekly usage windows natively. The footer shows live Nexus
  usage for direct and virtual Fireworks models, updates after HTTP 402 limit
  responses, and shares one cached store across Pi sessions.

### Fixed

- Full-screen views (tool popups, the job and agent inspectors, `/swarm`): a
  view that Pi takes off screen without closing it no longer counts as open.
  Before, its redraw timer kept running, and the next click on a row opened
  nothing.
- Full-screen views share one step in how Pi draws its overlays. Before, each
  view opened added one more, and they piled up until Pi restarted.

## 0.55.1 - 2026-12-24

### Fixed

- Computer Use: find the signed `codex` helper in the `codex-cli/CodexCLI.app/Contents/MacOS/codex`
  layout introduced by recent macOS ChatGPT app updates (while keeping the legacy
  `Contents/Resources/codex` fallback for older app versions).

## 0.55.0 - 2026-12-24

### Added

- Session Log (opt-in): `session_log` gives the agent read-only SQL and full-text
  search over your past Pi sessions, from an index on this machine that each call
  brings up to date. Put `"sessionLog": { "enabled": true }` in `pi-extras.json`
  to turn it on; `exclude` keeps the sessions of folders out. `/session-log` shows
  the size and state of the index, and `/session-log delete` deletes it. Subagents
  and swarm workers get neither the tool nor the index.
- Shell memory: on Linux, the bash calls and shell jobs of all your Pi sessions
  now share one memory limit. They may take all free memory but a reserve: a
  tenth of the machine's memory, at most 4 GB. While they run, Pi works the limit
  out again every 2 seconds. Before, agents that built and tested at the same
  time could take all memory, and then every session stood still for up to 41
  seconds at a time. When the kernel ends one of their processes for memory, the
  result says so, and the rest of the command goes on. When a job runs on after
  that, the model gets a message about it. A call that starts while memory is
  short gets a short note. The limit is on for machines with 16 GB or more.
  `shellMemory.reserveGB` in `pi-extras.json` sets the reserve and turns the limit
  on for smaller ones; `0` turns it off. See Shell memory in the README.
- Pull Link: `comments` works for TikTok videos. The result shows the most liked
  comments with their author, likes and replies, and the number of comments
  read. The list needs no login. It often ends before the video's total, and
  when TikTok refuses it, one line says why. Before, the result said
  `No comments were returned.` for every TikTok video.

### Fixed

- Auto-update: when the test of a new version runs out of time on a busy
  machine, the next try starts from the files that the first one compiled.
  Before, each try compiled all of them again, so an update could time out
  twice and then wait 24 hours.
- Tool Display: an `agy_edit` card shows its changed lines and their count
  again. The Antigravity client stores each diff with its path, which the card
  did not read.
- Pull Link: a large page no longer stops the session while its text is made. A
  1.3 MB page held the TUI and all other agents for about 0.6 seconds; now a
  worker thread reads it. An abort also stops such a read at once.
- Rate-limit recovery: after a local model server was down, Pi continues the
  task only when that is still due. Before, a "continue the task" run that nobody
  asked for could start in these cases:
  - after a reload in a `/clone` or `/fork`, or in a session that you came back
    to more than 10 minutes later,
  - after a message that you sent during the failing request had already carried
    the task on,
  - after `/tree`, on a branch without the task.
- Rate-limit recovery: when the local server answers, or you switch the model,
  during a `/tree` summary, the task continues only if you stay on its branch.
  Before, the run started at once, and its reply landed on the new branch.
- Subagents: when a finished agent can't start again, main gets that report
  once. Before, a parent that waited for the agent got it twice, and a report for
  a parent that had stopped was lost. It now goes to the nearest agent above that
  still runs, or to main.
- Subagents: an agent is no longer told that it changed files which another
  agent's shell changed at the same time. Before, this happened when the other
  one held the edit lock, and the report named files that the agent never touched.
- Subagents: a question to an agent that waits on a paused or stopped one goes
  through. Before, after a restart, the team could refuse it as a loop.
- Subagents: an agent in a worktree whose source checkout is gone no longer
  reads other agents' sessions from its shell. Before, nothing hid them and no
  warning said so.
- Subagents: a warning says when `AGENTS.child.md` is there but can't be read.
  Before, subagents got main's `AGENTS.md` files with no word about it.
- Subagents: `mktemp` and other tools that need a temporary folder work in a
  read-only shell when your `TMPDIR` is not `/tmp`. Before, they failed with
  `Read-only file system`.
- Subagents: the plain `/subagents` list keeps its columns in line when an
  agent is `interrupted` or `stopped (orphan)`.
- Tool rows: the preview of a call that the model still writes, and of a
  running compaction, drops characters that reorder or hide text. Before, only the
  finished row did, so a command could look different while it was written.

## 0.54.0 - 2026-12-23

### Added

- Swarm (experimental): `/swarm vm setup` installs a small Linux VM, and from
  then on each run gets one for its workers' shells and read tools. Workers can
  write, build and test there, and the VM has only copies of the repositories.
  `/swarm vm off` turns it off, and `/swarm vm remove` deletes its files. For
  Linux, and Macs with Apple silicon. See docs/swarm.md.
- Search Swarm (`/skill:search-swarm`): skill and copy-ready swarm script
  template (`skills/search-swarm/references/compete-template.js`) for diverse,
  verifier-gated trajectory search on top of `swarm` worktrees, with a 3-way
  Fork-or-Single gate, a condensed `attempts.tsv` ledger, and a 2-round
  local-minimum stop rule.

### Fixed

- Usage limits: a subagent's replies now update the limits that the footer and
  the `usage` tool show, also for ChatGPT plans. So does a plan limit that
  refuses a subagent, when the provider names the window or its reset. Before,
  only main's replies did, so a reading could stay the same for hours while
  subagents used up the window.
- Usage limits: a long reply that started before a refusal no longer clears it
  when it ends.
- Usage limits: Pi sessions on one machine take turns to write the shared
  readings and to ask a provider for new ones. Before, several sessions could
  ask at the same moment, or drop each other's readings.

## 0.53.0 - 2026-12-23

### Added

- Kagi Search: all agents on the machine now share one line, over every Pi
  session and every swarm: about 30 requests a minute, after a first few at
  once. A search waits for its turn and no longer fails when many ask at the
  same time. The one that has waited longest goes next, and a search of your
  own session goes ahead of those of agents. The row says `waiting for its turn`.
- Swarm: `read` in a script's meta names the folders and files that its workers
  read, such as `read: [".", "~/data"]`; `"."` is this session's repository. The
  report lists the places that workers asked for and could not read.
- Swarm: `drain`, in the tool and as `/swarm drain <id>`, starts no more agents,
  lets those at work finish, and then reports. The answer says how many wait for
  a provider that turns them away, and when the next try is.
- Swarm: after five workers, `/swarm`, `status` and the report say what one
  takes in time, cost and Go share, and what the calls still open would take.
  Main gets a note when a run grows past its plan by half. The run goes on.
- Swarm: main gets a note when a script makes calls that can't run, such as one
  with an unknown option. Before, only the run's log had it, and the run looked
  healthy while a part of its work never began.
- Swarm: `agent()` and `vote()` take `phase: "title"`, for groups of agents that
  run side by side.
- Swarm: the line above the editor shows how far the current phase is, such as
  `Verify 3/4, 12 of 33`.
- `subagents.hidePaths`: more files and folders that swarm workers and
  `readOnlyShell` subagents never read.

### Changed

- Swarm: workers have the web tools by default. `web: false` in the script's
  meta takes them away. An interrupted run of an earlier version still resumes
  with its results.
- Swarm: workers with the web read this session's repository, the system, its
  toolchains, their skills and the pages they saved, and no other folder, since a
  web page can mislead a worker and a URL can carry out what it read. A run whose script
  names a folder elsewhere does not start, and the error has the `read` line to add.
  They fetch only GitHub repositories that anyone can see.
  Of a skill's folder they do not see `.env` and other files that hold logins, nor
  what git ignores there when the skill is a project's top.
- Swarm: 16 agents work at once by default, up from 12. Set
  `swarm.maxConcurrent` in `pi-extras.json` to a higher or lower number; a
  script's `meta.caps.maxConcurrent` lowers it for one run.
- Swarm workers and `readOnlyShell` subagents can no longer read your logins,
  keys and shell histories (`~/.ssh`, `~/.config/gh`, Pi's `auth.json`, copies
  of them, token files under `~/.config` and other known places) or the
  environment of other programs, with a read tool or in their shell, and their
  shell gets no environment variable that looks like a login. Before, what such an
  agent read there would have gone to its model's provider. Other subagents
  keep their access, since their work can need `ssh` or `gh`.
- Swarm: the plan says what workers can read, and that its sandbox line is
  about the script.
- Host guard: exact built-in official documentation hosts, such as
  `developer.mozilla.org`, `sqlite.org` and `rfc-editor.org`, always pass.
  Naming `github.com` also covers `raw.githubusercontent.com` and
  `gist.githubusercontent.com` (and `gist.github.com` covers
  `gist.githubusercontent.com`). For any other site that nothing has named, the
  refusal says to search for it first.
- Kagi Search: when Kagi limits the rate, every agent pauses for a minute (or
  for the time that Kagi names if that is longer, and longer when it refuses
  again), and then goes on. After a check or a dead login, searches stop on the machine for
  a while, or until the token file has another login. Before, one agent stopped
  until Pi restarted, and the others went on.

### Fixed

- Swarm: a run that was stopped or ended at a limit before its script returned
  reports what its finished agents found, by phase. Before, it said that the
  script returned nothing.
- Swarm: the speed, the number of live agents and the count of finished ones
  keep the most room they have had in a run, so the line above the editor and the tool's row no longer move
  when a number gets shorter or the run writes nothing for a moment.
- Kagi Search: the limit of 30 requests a minute held for each agent alone, so
  a swarm could send many times that.

## 0.52.0 - 2026-12-23

### Added

- Swarm: a run shows which workers used all their turns, since such a reply
  may be incomplete: an empty list can mean that the worker found nothing or
  that it did not finish. The report names them, the journal has `turns` and
  `atTurnLimit`, and `/swarm` marks them in the phase, in the agent list and
  on the agent's page. A resume still reuses such a reply.
- Swarm: a run's line above the editor names the provider and the models that
  its live agents run on, such as `opencode-go/deepseek-v4.1-flash`.
- Swarm: Enter on an agent in `/swarm` opens its whole chat, live while it
  works. `m` shows the messages of a run as a stream: each task that the script
  sent, and each reply or failure that came back.
- Swarm: `agent(prompt, { details: true })` resolves to `{ reply, turns,
  atTurnLimit }`, so a script can give the rest of the work to another worker.
- Swarm: `vote(n, prompt, { voters: [{ angle, model }] })` gives each voter an
  angle, a model or both, so the voters do not all make the same mistake. A
  `vote()` with no `voters` works as before.

### Changed

- Swarm: a run has no limit on agents, turns, time or spend. Its agents work
  until their tasks are done, 12 at once (`swarm.maxConcurrent`, now with no
  maximum). Before, a worker was cut off after 12 turns or 10 minutes, and a run
  after 64 agents, 60 minutes, half of a provider's 5-hour window or 90% of it.
  `swarm.maxAgents`, `maxTurns`, `maxWallMinutes`, `workerMaxMinutes` and a
  script's `meta.caps` still set limits. The maximum of 256 agents is gone; the two
  time limits go up to 24 hours for a worker and 24 days for a run. The
  tool tells the model to set one only when you asked for it.
- Swarm: the settings `allowanceShare`, `windowRisePct`, `windowMaxPct` and
  `fallbackCostUsd` are no longer read, and the plan warns when one is there. The
  Go window guard is gone, with its files in
  `~/.local/state/pi-extras/swarm/go-ledger/`: you can delete that folder.
- Swarm: `subagents.maxRunMinutes` no longer cuts a worker short. A
  `subagents.maxRunCost` that you set still holds for each worker.
- Swarm: `/swarm-research` checks all claims of its angles, in place of 16.
- Swarm: prompts, replies and voters' reasons have no length limit of their own.
  Before, a script failed when a prompt was longer than 30,000 characters, such
  as one that gives a worker the findings of a whole phase.
- Swarm: main gets the whole result of a run, unless the result would take more
  than a third of main's free context. Before, it was cut at 12,000 characters.
- Swarm: a run shows its spend as list dollars and tokens, as the footer does, in
  place of Go allowance units. The Go use shows as a share of a 5-hour window.
- Swarm: an agent that its provider turns away for a while (a rate limit, a busy
  server, a usage limit) goes back in line and later goes on in its own chat.
  Before, it failed. The run learns how many agents such a model takes at once
  and starts no more than that. When it answers nobody, one agent tries now and
  then, or at the reset time, however far away it is; agents on other models go
  on. The run gives up on a model that names no reset only after 8 days at a
  limit, or 6 hours when its server is down, and the report names `/swarm resume`
  for the rest.
- Swarm: a dropped connection and a server error such as "fetch failed" or a 500
  put an agent back in line too, in any wording that Pi itself retries. Before,
  a short outage could end every agent that was at work.
- Swarm: a run has no limit on its `agent` and `vote` calls in all; before, it was
  stopped after 10,000, votes included. A script may compute for 5 minutes with
  no agent at work, in place of 15 seconds.
- Swarm: a worker on a local server that is down goes back in line, and its run
  says so. Before, it waited inside its own request, unseen, and kept its place.
- Swarm: main gets a message when a model keeps a run's agents waiting for long,
  with the reason and the time of the reset. It gets none when it runs on the
  same provider plan itself.
- Auto-update: a session with a live swarm does not update by itself until the
  run ends, since a reload would end the run.
- Swarm: a request that failed no longer uses up one of a worker's turns.
- Swarm: a result that is still too long keeps its structure. The indents
  go first, then the reasons of voters, then the ends of other long strings,
  and only then the last items of long lists and the last keys of wide objects.
  The report says what was shortened and names a file with the whole result,
  beside the journal.
- Swarm: after a script error, the report says first how many done results are
  saved, and how to go on with an edited script. Before, it did not mention a
  resume, so a run could be started over from nothing.
- Swarm: the report splits the list cost by provider, so it can be compared with
  the rows of the Status Plus footer.
- Folded mode: when the model thinks faster than the line can show, a sentence
  stays until it can be read, for up to three seconds. Then comes the sentence
  that says most of those since, such as a finding, a change of mind or a
  decision, in place of the newest. The line turns over whole for it, like a
  card, so it looks different from words that are written as they stream.
- Swarm: the report puts agent labels in quotes, since a script can take them
  from a worker's words.

### Fixed

- Status Plus: the footer counts what swarm runs spend, each reply on the row
  of the provider that billed it. A swarm counts however it started: with the
  `swarm` tool, from a script, or with `/swarm run`, `/swarm resume` or
  `/swarm-research`. A live run counts too, at most 3 seconds behind, and a
  run from before a restart counts from its journal, also one that an earlier
  version started inside a codemode script. A resume does not count
  reused results again. After `/undo`, a run of the removed branch does not
  count, and a fork keeps the runs that it copied the start of.
- Status Plus: after `/undo` or a move in `/tree`, the footer shows the totals
  of the new branch at once. Before, the old totals stayed until the next
  message or for up to 30 seconds.
- Status Plus: a provider's row leaves the time out when nobody measured it,
  in place of `0.0s`.
- Subagents: an OpenCode Go child no longer writes the whole team index to
  disk with each reply. Such changes wait for the write that comes at most
  every 5 seconds, as other counts do.
- Swarm: `agent()` resolves to `null` for a worker that failed or was stopped,
  as documented. Before, a script without a schema got the worker's last words
  as if they were its reply.
- Swarm: a run's journal gets what its live workers spent at least once a
  minute, so a crash keeps it. Before, a worker's spend came with its end.
- Subagents: a used-up plan whose error names no reset takes it from the reply's
  `Retry-After` header, up to a month ahead. "Resets in 2 weeks", "try again in 3
  hours" and a reset given as an ISO time are read too.
- Subagents: the index of a team of thousands no longer takes most of Pi's main
  thread, and a long task is no longer held in memory whole.
- Subagents: the subagent host version is now 17: the first reload after the
  update interrupts running children, then resumes them.

## 0.51.3 - 2026-12-22

### Changed

- Folded mode: the row under the live line says what a tool call does, step by
  step, while the call is written and while it runs: `Search for kv_pool in
  engine, check git status, run the tests`. A script reads as the calls in it.
  A step of a chained command that takes a while is named: `Run the tests (2
  of 3)`. A delete, a push, an upload and work on another host are always
  said, also at the end of a pipe: `Find *.log, delete them`.
- Phase Spinner: the status line says what runs (`Reading a.ts, b.ts`,
  `Waiting for reviewer`) in place of the tool's name, and `Writing a command`
  in place of `Writing bash call`. While the folded row says it, the status
  line has only the state: `Writing…`, `Running…` or `Waiting…`.
- Folded mode counts Antigravity's own tools by kind: `ran 4 commands, read 2
  files` in place of `used 6 tools`.
- Folded mode: the line of a run has a blank line above it also when it hangs
  under the reply that made the calls.

### Fixed

- Folded mode: the thinking line shows only the start of each sentence. A
  sentence longer than the line no longer goes on with its second and third
  part.
- Fullscreen: live thinking is part of the transcript and scrolls with it. In
  folded mode its line is right under the live line it belongs to; in the
  unfolded view its three lines, and the band of a compaction that runs, are
  under the last row. Before, they stood at the bottom of the screen, apart
  from a short transcript.
- Folded mode: the last words of a run no longer stay on screen after a
  message or a provider error ended it, nor show under the next run's line.
- Folded mode: a thought that comes after a reply's words has its `Thinking…`
  line at once, not only when a tool call follows it.
- The band of a cancelled compaction goes after two seconds. It stayed until
  something else drew the screen.

## 0.51.2 - 2026-12-22

### Added

- Auto-update: another extension can hold a session on its version while it
  runs work that a reload or a restart would end (`pi-extras:update-hold`, see
  the README). The status line says what an update waits for.

### Changed

- Folded mode: the thinking line shows the words as they arrive. New text
  writes over the old line from the left, and the old words fade ahead of it.
  The writing has a top speed, so the line stays readable with a model that
  streams thousands of tokens a second.

### Fixed

- Folded mode: the row under the live line stays while a status such as
  `Waiting for 1 background task` is shown, and between two thoughts. The rows
  below it no longer move up and down each time.

## 0.51.1 - 2026-12-21

### Changed

- Animations are smooth again: spinners, bands and clocks redraw up to 16
  times a second (8 before), and each step of a spinner shows for equally long.
- Folded mode: a live line starts with what the model does now, for example
  `Thinking…  ran 5 commands, read 2 files`, and lists only the calls that
  ended. It takes the state from the phase spinner, so the line and the status
  line always agree. The line is there from the moment the model starts to
  think, also before the first tool call and before any text of the thought.

### Fixed

- Codemode: the header of a running script keeps the present tense only for
  calls that still run: `Read 3 files, ran 2 commands, searching the web`. When
  every call ended and the script goes on, it says `script still running`.
- Folded mode counts each call in a script once, as the script's own header
  does: a script with 5 shell calls no longer reads as `Ran 10 commands`.
- Phase Spinner: output that arrives after its call ended no longer turns
  `Thinking…` back into `Running…`.

## 0.51.0 - 2026-12-21

### Added

- Transcript, a new extension (`PI_TRANSCRIPT=off` turns it off):
  - Scrolled up in fullscreen mode, the first line of the message you are
    reading under stays on the top row. Click it to scroll to that message.
  - A mouse selection copies the text as it was written: a paragraph the
    screen wrapped is one line, code keeps its shape and its tabs, and the
    margin, the status glyphs and the `copy` labels stay out.
  - Your messages and the editor start with a `❯`, in the column where a reply
    has its `●`.
  - The terminal draws its own cursor, so the cursor style set in the terminal
    or in Rex shows in Pi. Pi's `showHardwareCursor` setting and
    `PI_HARDWARE_CURSOR` win where they are set.

### Changed

- Live thinking is easier to follow. A summary block that Claude or Codex sends
  in one piece shows word by word, within 2.5 seconds, with its heading above
  it. Token streams show whole words, in lines that no longer re-wrap. In
  folded mode, a closed group shows one line of the current thought.
- Codemode rows read as the work they did. A script with one call looks like
  that call's own row. A script with several lists them in line with other tool
  rows, with timing bars only where calls really overlapped. Scripts being
  written or run say so in words, and output shows its last lines. Script
  errors are found even after returned text.
- Long sessions: each turn costs far less CPU. Cache compaction copies and
  hashes only the messages that changed since the last request, and the footer
  reads only what the transcript gained. On a 112 MB session, main-thread work
  per turn fell from about 3.7 s to 0.9 s, and pi-extras holds about 155 MB
  less memory.
- Loop Stall names the cause of each stall: Pi's own work, garbage collection,
  a file operation, a wait for a free CPU, or memory read back from swap.

### Fixed

- Copy Blocks: a card that fits on the screen has one `copy` label. Cards of
  ten rows or more had two. A quote around a code block leaves the label to
  the code.
- Tool Display: a path that starts with `@` is shown and linked as Pi 1.11
  reads it.
- Auto-update: the test of a new Pi now also draws a folded transcript and
  moves the mouse over it, so a Pi that breaks folded mode is not installed.
  The test drives Pi without a screen, and Pi 1.11.0 passed it.
- Folded mode: an error in a mouse event over a folded transcript shows a
  warning with the error in it, and no longer ends Pi.
- Subagents: Pi 1.11 keeps a leading `@` and Unicode spaces in tool paths, and
  its edit tool also tries macOS spellings of a name. The checks that keep a
  child in its worktree, and away from other agents' sessions, now check each
  place that Pi may use, and an edit locks the file that Pi finds.

## 0.50.2 - 2026-12-21

### Fixed

- Folded mode: Pi 1.11.0 crashed with "Cannot read properties of undefined
  (reading '0')" when the mouse reached the transcript. Pi 1.11 changed the
  child layout that its container keeps, and folded mode wrote the old one.
  Folded mode now writes the layout of the Pi that runs.

## 0.50.1 - 2026-12-18

### Changed

- Voice: setup starts only when you use voice: at your first dictation, with
  `/voice setup`, or when `/voice model` picks a model that is not installed.
  A session start downloads nothing and runs no microphone check. Before, a
  host that looked like it had a microphone started setup at each Pi start,
  for example a phone chroot that sees the phone's capture streams in
  `/proc/asound`. A model that an earlier session did not finish continues
  in the background at the first dictation of a later session, at most once
  per session, and one day after a failed download at the earliest.

### Fixed

- Voice: Parakeet v3 (670 MB) downloads from a pinned Hugging Face commit. On
  2026-12-14 k2-fsa replaced its release archive of this model with a new
  export, so each new install failed the SHA-256 check, and the next Pi start
  downloaded the 488 MB archive again. The pinned files are byte for byte the
  export that voice was tested with, so installed copies stay valid.
- Voice: when setup leaves a model out (not enough disk space, or a failed
  download), the message at the end of setup names the model and the reason,
  also for a model that you did not pick.
- Voice: `/voice setup` and `/voice model` install nothing while
  `PI_OFFLINE` is set, and say so.
- Voice: a model picked in `/voice model` while setup runs installs when that
  run ends. Before, the pick was dropped.
- Voice: a resumed download checks free space only for the files that are
  still missing. Setup removes the partial archive that a stopped 0.50.0
  download left behind (up to 488 MB).

## 0.50.0 - 2026-12-17

### Added

- Swarm: the `swarm` tool runs one job as many small worker agents in the
  background, from a short JavaScript script (`agent`, `vote`, `parallel`,
  `pipeline`, `phase`, `log`, `args`), and returns one report to main. See
  [docs/swarm.md](docs/swarm.md).
  - A run starts at once, with no approval prompt, from the tool,
    `/swarm run <name>`, `/swarm resume <id>` or `/swarm-research`, in every
    mode. A print or JSON session waits for its live run, up to the run's
    wall-time cap. Only the main session can start a run.
  - The caps and the sandbox are the trust root: the worker model allowlist
    (`swarm.models`: `flash` and `haiku` by default, and `synth`;
    `deepseek-v4.1-flash-fast` is always refused), caps on agents, agents at
    once, wall time, turns and half of each provider's 5-hour window (Go in
    the allowance units that each response reports), read-only workers, and
    writers only in their own worktrees.
  - `swarm.localModels` makes a model local: free, with its own limit at once
    on the machine across runs and sessions, and its own hours and time zone.
    An entry that Pi can't read never runs, also as main's model. There is no
    local model by default.
  - A guard across runs and sessions starts no Go agent once the OpenCode Go
    5-hour window would pass 90% (`swarm.windowMaxPct`). It counts OpenCode's
    usage reading and a ledger that every Pi on the machine shares.
  - The script runs in its own process under Node's permission model, with
    namespaces and a cgroup on Linux. No run starts where that process could
    reach the network, unless `swarm.allowReducedSandbox` is true.
  - The tool result carries the run's plan: phases, agents, models with their
    allowance estimates, caps, the Go window, the sandbox level, and a warning
    for OpenCode's peak hours (weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC,
    2x). A script's `meta.caps` can lower its own caps.
  - In-chat transcript row: Tool Display draws each `swarm` tool call live
    with its phases, vote counts, compact model plan, waterfall agent list,
    tok/s and unit budget, and updates its header band when the run finishes.
- Swarm: `/swarm` opens a view of runs, phases with a hive grid, agents and
  agent detail, with pause, stop, restart and save. `/swarm stop`, `log`,
  `script`, `resume` and `run` work without a terminal. A resume reuses the
  done results of a stopped, interrupted or capped run from its journal.
  Saved scripts load from `~/.pi/agent/swarms/`, and from
  `<project>/.pi/swarms/` in a trusted project.
- Swarm: `/swarm-research <question>` fans web research out to flash workers,
  checks each claim with three voters, and returns a cited answer that drops
  refuted claims and marks unverified ones.

### Changed

- Tool Display: redesigned codemode blocks, tool rows and thinking tails for
  clarity and lower CPU usage.
  - Codemode blocks summarize tool calls in plain words (stating failures),
    scroll to show the latest 3 calls with pinned failures (`⋯ N earlier`
    above) at fixed live height, draw timing bars for overlapping calls,
    surface failures inline with exit codes, show script errors with
    `codemode.js:LINE:COL` and an aligned caret, and soft-wrap
    syntax-highlighted numbered source on `ctrl+o`.
  - Fullscreen tool popups (`Sheet`) add a 1-line horizontal tab bar
    (`Output | Source | Calls | Images`), render real Kitty and iTerm2 inline
    images inside the scrollable viewport (with ghost-image cleanup on scroll
    and close), open codemode directly on human-readable Output (Markdown,
    pretty highlighted JSON, diffs, and `r` toggle for exact raw model
    payload), remove duplicated call lists and headers across tool popups,
    and support direct `Enter` drill-down into nested `subagent` and `swarm`
    views.
  - Unified `ctrl+t`, `ctrl+o`, and folded mode: `ctrl+t` toggles thinking
    everywhere (including inside closed fold groups), `ctrl+o` controls tool
    folds without hijacking thinking, open single-tool fold groups drop
    redundant summary headers, and closed fold groups show an image badge
    when hidden tool rows carry images.
  - Thinking tails step a screen at a time without per-token reflow.
  - Lower active-session CPU: settled `shell_job` and `subagent` rows cache
    their rendered lines, `FoldView` skips re-rendering closed settled groups
    and caches settled group facts, and Linux `sleep-watch` uses a reused
    16-byte `comm` buffer, foreign-UID PID cache, and adaptive 1.0 s / 2.5 s
    scan intervals.
  - Shared 120 ms animation grid (at most 10 redraws/s), cached footer and
    band painting, and shared `/proc` read buffer cut live CPU usage 2.4x to
    3.5x.
- Phase Spinner: added the `pi-extras:working-status` event so peer extensions
  (such as `pi-antigravity-thin-client` waiting on background tasks) can
  replace the active phase label in the editor divider with a sanitized
  session-scoped status until new tokens arrive or the run ends.
- Status Plus: removed the Antigravity ("Agy ... via agy") row from the footer
  (the `usage` tool keeps the data), and placed extension statuses (such as
  auto-update downloads and voice recording) inside existing footer rows so
  the footer height stays constant without cutting other footer cells.

## 0.49.8 - 2026-12-17

### Fixed

- Subagents: a finished subagent report now wakes the parent session even when
  it starts a queued `after` spawn, and the report names only the spawn it
  started (instead of waiting quietly for the downstream run).

## 0.49.7 - 2026-12-13

### Added

- Tool feedback: added automatic local failure, slow-call, and retry tracing
  (`~/.local/state/pi-extras/tool-traces.jsonl`, `0600` with `O_NOFOLLOW`),
  optional local-only `intent` metadata on `pull_link`, `kagi_search`,
  `gov_search`, `subagent`, `shell_job_start`, and `shell_job` (stripped before
  cache keys and upstream HTTP), and the `npm run tool-patterns` clusterer.

### Fixed

- Subagents: messaging `main` or `all` with `check` now returns a clear refusal
  instead of `"No agent named main. Agents: main, ..."`, and `childMessageTool`
  omits `check`, `fixUntilPass`, and `checkTimeoutMinutes` from the tool schema
  for leaf, read-only, `readOnlyShell`, and non-bash children.

## 0.49.6 - 2026-12-11

### Fixed

- Subagents: the main session's active model is now always available to
  subagents alongside `/scoped-models`, including when `/scoped-models` is
  narrowed or empty and after `/model` switches mid-session.
- Subagents: out-of-scope hints for bare model IDs shared across multiple
  providers (such as `gpt-6.3-astra`) now list matching provider refs and keep
  the `/reload` hint when one of those providers is configured in settings.

## 0.49.5 - 2026-12-11

### Fixed

- Status Plus: a `codex.rate_limits` event now replaces the whole Codex reading.
  After a move from Plus to Pro, the footer and the `usage` tool kept the old
  5h window (for example `5h ~100%`) until its reset, but Pro plans have no 5h
  window. Windows that the event leaves out now go.

## 0.49.4 - 2026-12-11

### Fixed

- Status Plus: the footer shows Codex 5h and weekly limits again. Pi's default
  `auto` transport sends Codex requests over a WebSocket, which has no HTTP
  reply headers; the limits now come from the `codex.rate_limits` stream
  event that the Codex backend sends on that transport.

## 0.49.3 - 2026-12-11

### Fixed

- Cache Compaction warmer: resolved cache lifetime from observed assistant
  cache writes (`cacheWrite1h`, `ephemeral_1h_input_tokens`,
  `ephemeral_5m_input_tokens`, and `cache_creation`) with request payload
  `cache_control.ttl` and Meridian checks as fallback. Idle `claude-code`
  sessions now warm every 54 minutes instead of every 4 minutes 30 seconds.
  The warmer walks backward across pure cache-hit turns up to compaction or
  model changes, reschedules Turn 1 when `message_end` delivers 1-hour
  retention (including turns longer than 270 seconds), and preserves
  `cacheWrite1h` in `pi-extras.cache-warm` entries.

## 0.49.2 - 2026-12-10

### Added

- Status Plus and Usage Guard: added `google-ai-ultra` support. The footer
  shows an `Ultra` row with a rose tag, estimates session and ledger spend at
  Gemini API list rates (since Pi's `google-ai-ultra` catalog prices every
  token at zero), and displays a 30-day local token and list-price total
  (`30d <tokens> tok (~$<usd>) · no meter`) from an incremental shared
  session index (`usage-dollars/google-ai-ultra-v1.json`).
- Usage Guard and Tool Display: `google-ai-ultra` models are no longer
  treated as free or unmetered. The `usage` tool reports a `googleAiUltra`
  30-day local usage block (total tokens, estimated list-price USD, and
  per-model breakdown) and notes that Google does not expose a remaining
  monthly quota meter yet.

## 0.49.1 - 2026-12-07

### Changed

- Tool Display, codemode rows: a script of 5 calls or more shows one strip
  of status cells (▮ ok, ✕ failed, ▯ running, - stopped, ? unfinished) with
  a count, then a line for each call that did not end well (3 at most) and
  one for the newest running call. A failed call's line shows its command,
  not the JSON of its arguments, and the first line of its error under it.
  A 12-call script with one failure takes 8 lines on a phone (44 columns),
  and the failure shows without ctrl+o. A cell keeps its place while the
  script runs; past 2 rows, the oldest rows leave and the count says how
  many. A tap on a finished script with a failure opens the popup on that
  call. Scripts of 4 calls or fewer keep a line per call, and ctrl+o still
  lists every call.
- Tool Display: on a narrow row, a call being written keeps its name: the
  rail gives up `writing` and the size before the title is cut.

### Fixed

- Tool Display, folded mode: in an open group, the first line of a reply
  without calls (a live thinking tail, a Thought line, its text) went missing
  in terminals built on Ghostty, such as Rex. Pi starts such a reply with a
  prompt mark (OSC 133), and the group's rule came before it, so the terminal
  moved the rest of the row to a new line, where the next row drew over it.
  The rule now comes after the mark.
- Phase Spinner: a narrow end row ("Worked for 6s, done 8:09 PM, avg TPS
  816.6") was cut inside a part, so a phone showed "avg TPS 816." as if it
  were the number. The row now drops whole parts, and cuts only its first
  part, with "…".
- Popups: a step list taller than the popup now scrolls to the selected
  step. Before, a codemode popup that opened on a late call at phone height
  did not show that call in its list.
- Shell Jobs and process-tree bash: Pi 1.8 can give a shell that reads its
  command from `PI_BASH_COMMAND` (Windows bash). Jobs and tree calls now
  pass the command there for that shell.

## 0.49.0 - 2026-12-07

### Added

- Tab Status: in [Rex](https://www.superlogical.com/rex), child records of the
  Program Status Protocol (OSC 7501) beside the record Pi writes itself:
  `turn` with the current phase, `ask` (blocked, question) while a form from
  `artifact_ask` or `postbox_ask_human` waits for your answer, and one record
  for each live subagent and shell job. Titles are names and job titles, never
  tasks or commands. `tabStatus.programStatus` (`"auto"`, `true`, `false`)
  controls them. No OSC 9 or 777 notifications: Rex's apps alert from the
  records.
- Rex Open: `/open` in a Rex pane opens a link from the session on the
  device that shows the pane, with `rex open`.

### Changed

- Subagents: a `subagent` call that names no thinking level, on the
  caller's own model, now gets the level the caller runs at now, before the
  `enabledModels` pattern, `modelThinkingLevels` and the default. Before, a
  main session switched to `xhigh` still started same-model children at the
  configured level. Panels and a child's own subagents follow the same rule.
- Status Plus: in a Rex pane a click on a link opens it on the device that
  shows the pane (`rex open`). Before, Pi ran `xdg-open` on the host, which a
  headless host does not have, and the click did nothing.
  `statusPlus.openLinksInRex: false` keeps Pi's behavior.

## 0.48.1 - 2026-11-30

### Fixed

- Subagents: with `subagents.codemode` on and `PI_CODEMODE_MAX_WORKERS`
  below `maxConcurrent` + 1, every `subagent` call failed with "Cannot read
  properties of undefined (reading 'ports')": the start's warning read a host
  that was not open yet. The start now raises the limit in main's process
  instead of warning, so sessions that no shell profile sets up (tools,
  timers, other sessions) get enough codemode workers.

## 0.48.0 - 2026-11-30

### Added

- Tool Feedback: a `tool_feedback` tool. An agent reports a tool problem (a
  gap, a bug, a misleading error, a slow call, a wrong refusal, a workaround)
  once, at the moment it hits it. Each report is one JSON line in
  `~/.local/state/pi-extras/tool-feedback.jsonl` with the session id, folder,
  model and the tool's last error. No network; credential-like text becomes
  `***`; one record per problem and at most 10 for each session. Subagents
  keep the tool with an allowlist and when read-only.
- Subagents: `subagents.codemode` in `pi-extras.json` (default `"off"`) gives
  children Pi's `codemode` tool with a `codemode.mode` of `"on"` or `"only"`,
  for all models or by exact `provider/id`. Script calls pass the child's edit,
  read, budget and bash guards like direct calls. A session start warns when
  `PI_CODEMODE_MAX_WORKERS` is below `maxConcurrent` + 1, because children
  share main's process and its codemode workers. Reason: an eval on
  2026-11-30 (7 tasks, 203 runs) found 14 to 15% fewer turns for Opus 5.5 and
  DeepSeek V4.1 Flash with codemode `"only"` than with no codemode.

### Changed

- Auto-update: the log and state sanitizer now also removes private key
  blocks, `name=value` secrets, AWS, Hugging Face, Google and JWT tokens. It
  shares one redactor with Tool Feedback (`lib/secret-redact.ts`).

## 0.47.9 - 2026-11-29

### Changed

- Usage: usage now decides when work runs, never what runs. The `usage`
  report starts with `action` (`none`, `near-limit` at 90% or more, or
  `exhausted`) and `says`, one sentence on what to do; `walls` lists the
  windows at or near their limit. The agent's copy of the report has no pace
  figures unless it passes `pace: true`, and never the `above pace` word; the
  usage row and popup still show pace to you. Warnings carry no pace clause.
  Agents had moved reviews and UI work to weaker models and cut work at 20% to
  47% of a week because the report said "above pace".
- Usage: the tool's guidelines no longer tell the agent to size each
  subagent's `maxCost` from the dollars left: `maxCost` is a guard against a
  runaway run, from the task's size. The subagent tool's `maxCost` text says
  the same.
- Usage: a session budget records who set it. The report gives `setBy`
  (`agent`, `user`, or `unknown` for an older entry) with a note, and a budget
  warning says who set it, so an agent cannot call its own budget the user's.

## 0.47.8 - 2026-11-27

### Fixed

- Usage: a reply that carries fewer limit windows than the last one no longer
  hides the others: each window keeps its last reading until its reset, also
  across Pi processes, and every window is kept, not only the three fullest. A
  reading more than 30 minutes old still fires band and budget warnings, and
  the warning says how old it is. After a Sign in with ChatGPT plan limit, a
  full window in a reading of the last minute gives Rate Limit Recovery its
  reset, and an Anthropic window that its headers mark `rejected` shows as full.
- Usage: a Codex reply that leaves out a window length now updates the
  window the last reply named, not a second one. A reading another Pi process
  shared with the same stamp is joined by window, and a plan-level
  `anthropic-ratelimit-unified-status: rejected` marks the window that its
  representative claim names.
- Usage: Status Plus no longer polls the undocumented usage endpoints of
  Anthropic (`api.anthropic.com/api/oauth/usage`) and ChatGPT
  (`chatgpt.com/backend-api/wham/usage`), and no longer reads Claude Code's
  login file (`~/.claude/.credentials.json`). A provider can flag an account
  for such calls. Anthropic and Codex plan limits now come only from the
  rate-limit headers of real replies. Each Pi process shares its newest
  reading with the others, so a new session, a `claude-code` session and an
  `openai` session (Sign in with ChatGPT) show the plan's last reading. Before
  the first reply with these headers, the row shows no limits. A reading older
  than 30 minutes shows as approximate until its reset. The Claude Enterprise
  monthly meter from Anthropic's usage endpoint is gone. The `usage` tool's
  `refresh: true` sends no request for these limits and says that they come
  from the last reply. After a Sign in with ChatGPT plan limit, Rate Limit
  Recovery waits only when an `openai-codex` reply of the last minute gave the
  plan's windows. A Meridian proxy's quota route is still polled.

## 0.47.7 - 2026-11-26

### Fixed

- A long session with many agent, mail and mesh messages lagged, and its main
  thread used almost all of one CPU core. Fold mode draws every row of the
  transcript on each frame, and the cache of laid-out message bodies kept only
  32 bodies. With more bodies on screen, each frame parsed and highlighted the
  Markdown of every body again. The cache now keeps the bodies that the last 8
  frames drew, and lets go of the others once it holds more than 4 million
  characters. A theme switch still shows the bodies in the new colors. In a
  benchmark with 500 messages, a frame takes about one tenth of the time that
  it took before or less.
- Loop Stall writes its log line off the main thread. A slow disk no longer
  adds a blocking write to each stall that it logs. When Pi quits, it waits
  for the lines that are not written yet, for 1 second at most, so a write
  that hangs does not keep Pi open.

## 0.47.6 - 2026-11-23

### Fixed

- Usage: Antigravity (`agy`) use was hard to see. The Status Plus footer now
  has an `Agy` row with the 5-hour and weekly percent of each model group, a
  `full` mark for an exhausted window, the reset time of the tightest window,
  and the reading age when it is over 10 minutes.
- Usage: the `usage` tool and the `/usage` command now list every Antigravity
  window (percent used, status, reset time, reading age) and the exhausted
  ones, also without `all: true`. In the dollar figures, every model group is
  listed, and a group with an exhausted window shows 0 USD left.
- Usage: a session that ran an `agy` command gets one notice per window and
  reset when an Antigravity window reaches 95 %.
- Usage: an Antigravity reading is stale after 20 minutes (was 45), and Status
  Plus reads the agy-quota file every minute (was 5 minutes).

## 0.47.5 - 2026-11-22

### Changed

- pi-extras requires Pi 1.6.0 or newer. Development uses Pi 1.6.0. Update Pi
  before you update pi-extras.

### Fixed

- Fold mode: on Pi 1.6, a click on a folded line or on the rows of an open
  group did not reach that row. Pi 1.6 keeps the child layout of a container
  in a new field (`childLines`), and fold mode wrote the old field. Fold mode
  now writes the new field, so Pi sends each click to the row drawn there.
- Subagents: on Pi 1.6, the inspector added the task note of a queued agent,
  or a failure from outside its replies, again on each frame. Pi 1.6 gives a
  container's cached lines back while its children do not change, and the
  inspector added its notes to those lines. It now adds them to a copy.
- The typecheck passes on Pi 1.6. Pi 1.6 makes `render()` return
  `readonly string[]`. The components that pass on Pi's lines now say so.
  The editor wrapper gives Pi a copy, because Pi's editor contract is a
  mutable array.

## 0.47.4 - 2026-11-22

### Added

- Usage: Antigravity windows. Status Plus reads the file that the separate
  agy-quota poller writes (`~/.local/state/agy-quota/latest.json`) as the
  provider `antigravity`: `7d-gemini`, `5h-gemini`, `7d-claude-gpt`,
  `5h-claude-gpt` and `7d-argon`, with `all: true` only. They never apply
  to a Pi model and never warn. Calibrated windows get implied dollars per
  model group; a reading older than 45 minutes is approximate.
- Usage: OpenCode Go caps from the public model list
  (`opencode.ai/inference/go/v1/models`), read at most once a day and shared
  by the Pi processes. A failed fetch keeps the last good list; with none,
  the built-in table is the fallback, with a note. `perModel` covers every
  listed model, and `priceMultiplierNow` shows a price factor that applies now.

### Fixed

- Usage: the built-in OpenCode Go table was out of date. DeepSeek V4.1 Flash
  is $100 a month on Go (was $80) and GLM-5.3 $200 (was $15), and six models
  were missing.

## 0.47.3 - 2026-11-17

### Fixed

- Auto-update: a server that an extension of the smoke test Pi started in
  its own session (the pi-intercom broker) outlived the test, one process
  for each update, with its home deleted. The smoke Pi now gets a unique
  marker in its environment, and the test stops each process that has the
  marker when it ends.

## 0.47.2 - 2026-11-17

### Fixed

- Speed Up CI: `ci.mjs timings` kept absolute paths when the test runner
  named files through a symlink that the root did not use, or the reverse.
  On macOS the temp folder `/var` is a link to `/private/var`, so the skill's
  own test failed there. Paths outside the root are now compared again with
  both sides resolved.
- Speed Up CI: shard plans and timings sort by code point, not by the
  runner's locale, so runners with different locales compute the same plan.
- Speed Up CI: `ci.mjs audit` leaves out jobs that fail-fast cancelled,
  because their times are too short.

### Changed

- Speed Up CI, from its first real use on this repository:
  - New `scripts/node-test-timings-reporter.mjs` times each `node:test` file.
    Node's own JUnit reporter cannot.
  - The skill covers runners with no import-graph selector, GitHub's limits
    on jobs at the same time (5 macOS jobs on the Free plan), a shard count
    for each OS, tool caches inside `node_modules`, a target that needs a
    bill, and "after" numbers before the pushes are approved.
  - `ci.mjs audit` keeps the commit SHA of each run.

## 0.47.1 - 2026-11-17

### Fixed

- Rate-limit Recovery: on Pi 1.5, a dropped connection got only Pi's short
  retry (about 14 s), and then the run stopped. Pi 1.5 adds the cause to an
  SDK connection error ("Connection error.: other side closed
  (UND_ERR_SOCKET)"), and the classifier matched only the old text. It now
  reads the SDK's own text before the cause.

## 0.47.0 - 2026-11-17

### Added

- Speed Up CI skill (`skills/speed-up-ci`): the model makes a repository's
  CI fast without letting it lie. `ci.mjs audit` pulls the last runs with
  `gh` and splits each job into waiting, setup and running at p50 and p95,
  with the critical path and the slowest steps. `ci.mjs timings` and
  `ci.mjs shards` pack test files onto shards by recorded seconds, and
  `--matrix` gives one plan for all shards of a run. `ci.mjs select` makes a
  PR run the full suite when the diff touches an input that no import
  reaches, deletes a file, has a path that git quotes, or cannot be
  computed. The GitHub Actions reference adds a gate job, so a failed plan
  cannot pass as a skipped required check. Run `/skill:speed-up-ci`.

## 0.46.0 - 2026-11-17

### Changed

- Rate-limit Recovery: an interactive main session now waits for a provider
  cooldown by default (`autoWait` defaults to `true`). Only
  `"autoWait": false`, or `/rate-limit-recovery off`, turns it off.
  Noninteractive sessions and subagents still never sleep.

### Added

- Subagents: a run that meets the ChatGPT plan usage limit, with no
  fallback model left, waits in its parent for the reset and then goes on as
  the same run on the same model.
  - The child's own session still fails fast. The parent releases its slot
    and session, and the child's work clock stops during the wait.
  - The wait needs an exact reset from Codex, within `maxWaitSeconds`, and at
    most `maxRecoveries` waits per run. A parent that is blocked on the child
    stops its own clock too. An ancestor whose budget would end first makes
    the run fail with the reason.
  - A stop, a parent failure or a shutdown ends the wait. A message from
    main, the parent or the user resumes the run at once.
  - The child keeps its edit lock during the wait. A refusal says until when.
  - `rateLimitRecovery.subagentPlanWait` turns it on or off. Unset, it follows
    `autoWait`.
  - The subagent host version is now 14: the first reload after the update
    interrupts running children, then resumes them.

## 0.45.4 - 2026-11-17

### Fixed

- Rate-limit Recovery: a ChatGPT plan usage limit stopped the session, also
  with `autoWait` on. It sends no `retry_after`, so no wait was planned.
  - Codex (`openai-codex`) sends `usage_limit_reached` with `resets_at` and
    `limit_window_minutes`, in an HTTP 429 body or a WebSocket `error` event.
    The transport keeps only these fields, and the wait ends at that reset.
  - Sign in with ChatGPT (`openai`) sends no reset time. Recovery forces one
    poll of the plan windows and waits for the reset of the full window in a
    reading from the last minute.
  - With no fresh reading, no full window, or a reset after `maxWaitSeconds`
    (such as the 7-day window), the turn stops. The error gives the window,
    the reset time and the reason.
  - The poll runs only in a session that can wait. Esc ends it.
  - An `openai` API key is not the plan and never waits on it. Subagents still
    never wait; their error now gives the plan's reset time.

### Added

- Rate-limit Recovery: `planWaitBudget` (default `"each"`). Each ChatGPT
  plan-window wait gets its own `maxWaitSeconds`, so a long run can wait at
  several 5-hour resets. `maxRecoveries` still caps the count. `"run"` keeps
  one budget for the whole run.

## 0.45.3 - 2026-11-16

### Fixed

- Auto-update: an update reload could end Pi. An extension whose files
  changed on disk after Pi started got its new `index.js` but old modules
  from Node's cache, and its async start failed with an unhandled rejection.
  - From the start of an update reload until 2 minutes after its end,
    auto-update catches unhandled rejections. It logs each one and shows a
    warning. Pi keeps running.
  - When a native module (`.js`, `.mjs`, `.cjs`) of a loaded package outside
    the store changed after the process started, a package update restarts
    Pi through the launcher, not a reload. The check reads file modification
    times in the loaded packages and their `node_modules`, again just before
    the move. `update.log` names the files.
  - A synchronous throw from a timer or an event callback still ends Pi:
    Pi's own handler acts first.

## 0.45.2 - 2026-11-16

### Fixed

- Usage Guard: after a granted (banked) reset, a session could tell the agent
  that the window was "blocked by the provider (100% used)" and to stop at a
  checkpoint, from a reading taken before the reset.
  - A final warning from a reading older than 60 s first gets one forced poll.
  - A block warning needs a reading that shows the block, sampled in the last
    60 s, with no successful response since. A quota rejection names no
    window: it starts a poll, and the new reading decides. There is no block
    warning below 95% used: a proxy can keep an old "rejected" status there,
    and the provider's own error still reports a real block. A 429 with a
    `retry_after` under 15 minutes is a burst limit and does not count.
  - A warning is shown and recorded at the end of its turn only when the
    newest reading still supports it, and a shown block leaves later
    requests when its evidence no longer holds.
  - A window that reads 50 points below the reading that fired its warnings,
    in the same reset cycle, arms them again, so a real 95% or block later in
    that cycle still warns. Keys from older versions re-arm too.
- Limit store: a proxy that keeps its last rejection after a granted reset no
  longer keeps the window blocked when it reads 50 points lower with the same
  reset, also after a later rejection of another window.

## 0.45.1 - 2026-11-15

### Added

- Status Plus: `statusPlus.openLinksOn` in `pi-extras.json` names the SSH
  host of the Mac in front of you. In a remote session, a click on a link
  then opens it in that Mac's browser (`ssh <host> open -u '<link>'`, with
  no local shell) instead of only copying it. Only `http` and `https` links
  of plain URL characters, at most 8 KiB, open; the link goes to the Mac's
  shell as one quoted word. When the open fails, the link is copied as
  before, and the notice says why. Unset, nothing changes.

## 0.45.0 - 2026-11-13

### Added

- Defer Tools: a new extension, off by default. In each request to Meridian
  it marks the tools named in `deferTools.names` (`pi-extras.json`)
  `defer_loading: true`, so their declarations leave the prompt and the model
  loads them through tool search. The README gives a recommended list of 13
  tools. Turn it on only with Meridian 1.89.0 or newer: older builds send
  deferred tools in full and add a hidden model turn to each turn with a
  tool call. Each session keeps the list of its start in a session entry,
  also after a resume, fork or `/reload`, so a config edit never rewrites
  the prompt cache of a session. A session that had turns before it had a list never
  starts to defer. `PI_EXTRAS_DEFER_TOOLS=0` turns it off.
  Requests to other providers do not change.

### Changed

- Bash and Shell Jobs (Linux): when a bash call or a shell job ends, every
  process that it started ends too. This includes processes that moved to
  another process group or session, for example GNU `timeout`, `setsid` and
  `nohup ... &`. Before, these processes kept on running after the call.
  - With a systemd user manager, each call and each job runs in a transient
    scope (`systemd-run --user --scope`). The end sends SIGTERM to each
    process of the scope, waits 3 seconds, then uses `cgroup.kill`.
  - When systemd-run cannot start the scope, the command runs as before, in
    its own process group, and the end also takes the session and the
    descendants.
  - A call in a scope costs about 15 ms more.
- Bash: when the end of a call ends background processes, the result names
  them, at most 5, then a count:
  `` [Ended 1 background process when the call ended: sleep (pid 1234). To keep a process, start it as a shell job or with `systemd-run --user --unit=<name>`.] ``
  The bash tool gets one guideline that says this. To keep a server, start
  it with `shell_job_start` or `systemd-run --user --unit=<name>`.
- These tree operations are on by default on Linux only. On macOS and
  Windows, Pi's own bash operations run, as before.
  - `PI_TREE_KILL=0` turns them off on Linux.
  - `PI_TREE_KILL=1` turns them on for macOS (for a test only; never on
    Windows).
  - macOS test (macOS 27.2, `PI_TREE_KILL=1`): a timeout, an abort, and
    `nohup` or `setsid` children of a call that is still running all end.
    A process that leaves the group and loses its parent before the first
    process scan (1 second) stays alive, because macOS gives no session
    ID to read. Each call costs about 50 ms more there, one `ps` run. For
    this reason the default on macOS stays off.

## 0.44.2 - 2026-11-13

### Changed

- Subagents: the `subagent` tool description now stays within 4,096
  characters, with room for the line that Pi adds for `codemode`. Claude
  Code, which Meridian runs, cuts a tool description at that length, so
  sessions lost the end of the model guide, where the bans often were. A
  guide that does not fit is now cut before its last whole bullet, with a
  note, and its file path comes first. A long model table is cut so the
  guide keeps room for its first rules. Model lines now read
  `- anthropic/claude-opus-5-5: high`, without the display name.
- Tool Loadout: a message that another extension sends, for example a
  `/goal` prompt of pi-agent-goal, gets one more line when it names a tool
  in `toolLoadout.codemodeOnly`. The line says how to call that tool from
  `codemode`. Only that new message changes: the system prompt and the tool
  list stay the same for the whole session. Typed input is never changed.
- Skills: the descriptions of the bundled skills are shorter (two sentences
  each, at most 560 characters), so every session prompt is about 1,100
  characters smaller. They keep their trigger phrases and `/skill:` names.

## 0.44.1 - 2026-11-12

### Fixed

- Herdr Tab Name: a session that takes its tab's label while pi-intercom
  connects no longer stays listed in pi-intercom as `subagent-chat-<id>`.
  pi-intercom 0.18.1 loses a rename that comes between its broker
  registration and the broker's answer, and does not send it again until the
  next turn. With pi-intercom loaded, Herdr Tab Name now waits for that
  answer before it renames the session. A `/name` given in that time wins
  over the tab's label. When pi-intercom does not connect in 10 seconds
  (turned off, or no broker), the rename runs then, and later renames do not
  wait until it connects.

## 0.44.0 - 2026-11-11

### Added

- Herdr Tab Name: a new extension for Pi in a [Herdr](https://herdr.dev) tab.
  It keeps the session name and the tab's label the same. A session that has
  a name puts it on the tab, at the start and after each `/name`. A session
  with no name takes the tab's label, unless the label is empty or a number.
  A tab renamed in Herdr renames the session after the next run. Tools that
  address sessions by name (pi-intercom, for example) then use the name that
  the tab bar shows. It runs only in the TUI, in a tab with one pane, and not
  inside tmux or screen. `PI_HERDR_TAB_NAME=off`, or
  `herdrTabName.enabled: false` in `pi-extras.json`, turns it off.

### Fixed

- Subagents: a child no longer gets pi-intercom's `intercom` and
  `contact_supervisor` tools. A child runs in main's process, so it loaded a
  second copy of pi-intercom, joined the broker as one more session that any
  peer could start a turn in, and changed environment values that main's copy
  reads.

## 0.43.1 - 2026-11-10

### Fixed

- Usage: the report no longer gives two different figures the name
  `spentTodayUsd`. A monthly meter's growth today is now `meterSpentTodayUsd`
  (and `meterSpentTodaySinceLocal`). This machine's spend at list price is now
  `listSpentTodayUsd` per provider, and `listSpentTodayThisMachineUsd` and
  `listSpentTodayAllPersonalMachinesUsd` in the summary. On a Claude
  Enterprise meter the two figures differed by a stable factor of 0.76, and
  agents reported the wrong one.
- Usage: a monthly meter's dollars now give `meterPerListDollar`, the meter's
  growth per dollar of list-price spend on this machine over the same time
  (from $5 of list-price spend). Outside 0.9 to 1.1, a note tells the agent to
  use the meter figures for the budget and to divide meter dollars by the
  ratio to get a subagent `maxCost`, which is list price. A second note gives
  the list-price spend before the first meter reading of the day, which the
  meter figures do not include.

## 0.43.0 - 2026-11-09

### Added

- Loop Stall: a new extension that logs each time Pi's main thread stops for
  500 ms or more to `loop-stall.log` in the agent directory. Each line gives
  the length of the stall, the main thread's CPU time and the GC time in it,
  the slow synchronous file writes that ran in it, and the disk I/O pressure.
  `PI_LOOP_STALL=off` turns it off; `PI_LOOP_STALL_MS` sets the threshold.

### Fixed

- Subagents: Pi no longer freezes for seconds while children work on a busy
  disk. Pi rewrote `index.json` about every 5 seconds with a synchronous
  fsync on its main thread, and on a disk under heavy writes one fsync took
  up to 9.6 seconds. The keys did not answer for that time. Now the write
  and its fdatasync run in the background, one at a time, and the changes
  that come during a write go into one next write. A signal, a session start
  and a hand-over of the children to another version of Subagents still write
  the index at once. An older background write never replaces a newer one,
  also across a `/reload`. The index can lag the children by the time of one
  or two writes. If the process is killed hard (SIGKILL, out of memory, power
  loss) in that time, a restore can find a child as it was a moment before.
- Subagents: a child's report no longer waits for an fsync on Pi's main
  thread at the end of its run. The report is published at once and goes to
  the disk in the background; a flush that fails gives a warning.
## 0.42.3 - 2026-11-09

### Added

- Cache Compaction: `requestWindow`, per `provider/model`, the largest
  request that the provider accepts when Pi's `contextWindow` is a local
  compaction policy below it. The prefix summary uses the room above Pi's
  window. Before, a turn that went a few thousand tokens past Pi's trigger
  left too little room for the summary, and Pi's own compaction ran
  (`default (context-window)`). Then it wrote the whole new context to the
  cache again: 5 of 30 Fable 5.2 compactions on one day, at about $2 more
  each. A value below Pi's window has no effect.

## 0.42.2 - 2026-11-09

### Fixed

- Subagents: after a `/compact` stops main's run, main now gets the hidden
  reminder for the subagent mail that it did not reply to in these cases too
  (findings F1 to F4 of `formal/subagents-mail`). Before, main did not reply
  to that mail, and a child that asked a question waited until its reply
  timeout.
  - A note or question that started main's turn. Mail that starts a turn is
    now owed a reply when its `message_end` shows that it landed.
  - A relay or another custom message appended after the stopped run. The
    stop mark now ignores custom messages.
  - A `/compact` during main's settle check. `agent_settled`'s `aborted` now
    sets the stop mark.
  - A `/compact` that failed, or that Pi refused for a session too small to
    compact. The reminder now follows from the stop mark, and main gets it
    at once.
  - A `/compact` that Esc stopped during the summary, or that an extension
    cancelled (also an extension that loads first). Pi gives the same
    `aborted: true` for both. No turn starts then. The reminder goes into
    the session without a turn, and main owes it a reply: main's next turn
    reads it, whatever starts that turn. A message that the user typed
    during the summary gets the reminder in its own run.
- Subagents: a message that main sends to a child as the child's run ends
  is now the run's next prompt. Before, it could wait in the idle session's
  queue, and the quiet-spell release dropped it (residual R1 of
  `formal/subagents-lifecycle`). A stop in that moment is no longer
  overwritten by the end of the run.
- Usage: the `usage` tool is fast again. The first call in each Pi process
  and each subagent read the session files of the last 8 days again (about
  800 MB on a busy machine). That call took 10 to 25 s on a loaded machine,
  and up to 3 minutes in a busy long-running session. The processes of one
  agent directory now share the spend they read in
  `usage-dollars/spend-index-v2.json`, so each new byte is read one time.
  On op01 at load 50 to 60, a first call takes about 1 s, and a later call
  takes under 0.1 s. The report numbers do not change. The first read after
  an update fills the file and takes about as long as before.
- Usage: a poll for limits that does not answer in 2 s no longer holds the
  report. The report uses the last reading and names the provider in a note.
- Usage: a lock that another Pi session holds on a usage state file no longer
  stops Pi for up to 3 s. The tool tries the lock again in the background.
- Usage: `usage-guard.log` no longer gets "This extension ctx is stale" when a
  session quits during a turn.

## 0.42.1 - 2026-11-09

### Fixed

- Shell jobs: one job completion could reach the conversation two times. The
  most common cases were Esc in the TUI while a job ended, and `/compact`
  during a run: the completion stayed in Pi's queue, and shell-jobs sent it
  again. Shell-jobs now keeps each sent completion as held until it lands,
  and sends it again only when a run that settles with no abort proves that
  Pi dropped it. After an abort, a completion that Pi kept lands in the next
  run, and one that Esc dropped is sent again when the next run settles with
  no abort. It no longer starts a new turn right after Esc. A job that ends
  while a run waits before or after its agent loop (for example while Pull
  Link reads the links of a message) is sent when the loop starts or the run
  settles. The formal model (`formal/shell-jobs-delivery/README.md`) checks
  the fix, and a regression test covers each path.

## 0.42.0 - 2026-11-09

### Added

- Code Slop Rules skill (`skills/code-slop-rules`): the model measures the
  sloppy code patterns in a repository with a catalog of 25 ast-grep rules
  (TypeScript, JavaScript and Python), each with valid and invalid test cases.
  `slop.mjs measure` counts sites in source and tests apart, scans fix commits
  before and after each fix, and skips patterns that a configured ESLint or
  ruff already enforces. `slop.mjs adopt` copies the chosen rules into the
  repository. `slop.mjs ratchet` fails when a rule has more sites than its
  recorded baseline; `--update` refuses a higher count unless
  `--allow-increase` is given. Run `/skill:code-slop-rules`.
- pi-extras checks its own code with 15 of the rules: `npm test` runs
  `npm run lint:slop` first. The baseline (`lint/slop/baseline.json`) keeps
  the old sites; a new swallowed catch, `as any` in source, fixed sleep or
  other new site fails the run. The development dependency `@ast-grep/cli`
  0.51.1 supplies the binary.

### Fixed

- Subagents: a stop now stops a child whose prompt still waits before its
  run starts (an async `input` handler, an extension command, a login
  check). Before, Pi lost that abort, and the stopped child called the model
  on a disposed session (finding F1 of `formal/subagents-lifecycle`). The
  child's handle keeps the abort and aborts again when Pi starts the run.
- Subagents: a message during a stop no longer lets the old session run.
  The dispose of a child's session now aborts the prompt in flight and waits
  for it, so Pi's listener can stop the run (F2).
- Subagents: a second stop of a child that a message relaunched during the
  first stop is no longer refused as "already ended" (F3).
- Subagents: an old stop that ends late no longer clears the marks of a
  newer stop. `stopping()` stays true until the newer stop's report is up,
  and a stop by the parent stays silent. A run that a message started after
  a stop by the parent now reports when it ends (F4).
- Subagents: a message steered while the child's `input` handler waits is no
  longer lost when the run ends first. The run waits until Pi queued the
  message, then reads it (F5). This also applies at the end of a run's
  check.
- Subagents: a stop or a dispose of a child whose prompt waits before its
  run waits for at most 10 seconds, and the child's run still stops when it
  starts. A compaction before the run is also cancelled.
- Subagents: `HOST_VERSION` is now 12 (the child handle can report steers
  still in flight). At the first `/reload` to this version, a session's
  running children are interrupted and then resumed.

## 0.41.0 - 2026-11-08

### Added

- Formal Verification skill (`skills/formal-verification`): the model picks
  the strongest target in a codebase (races, retries, at-most-once delivery,
  reload and restart hand-over), writes a Quint model with each action cited
  to code, and checks every order of events within stated bounds with TLC.
  Each property must fail on a mutant that copies a code change. A
  conformance test replays model traces against the real code.
  `scripts/fv.mjs` installs pinned Quint and a Temurin JRE at user scope,
  runs every check of a record (`fv.json`) against its expected result,
  writes random and witness traces, and lists covered code that changed after
  the sync commit. Run `/skill:formal-verification [area]`. Based on the
  goals of Lauren Tan's MIT pstack skill create-formal-verification-skill.
- A formal check of shell-jobs completion delivery
  (`formal/shell-jobs-delivery`) and its conformance test
  (`tests/shell-jobs-delivery-conformance.test.mts`). It found that one
  completion can be delivered two times: a send that Pi defers during
  `agent_settled` is invisible to the next reconcile. One job and an abort
  that keeps the queue (the RPC `abort`) are enough, and so are two
  jobs that end in the same run (live repro `repro-f2.mts`). Not fixed yet; see
  its README.

## 0.40.1 - 2026-11-08

### Fixed

- Rate Limit Recovery: a local server that replies "not ready" (502, 503,
  504, an empty model list, or a refused connection) is now one quiet wait.
  Before, the 10 min fallback timer sent the request again anyway, so Kiln off
  for the night added a failed request and a resume message to the chat every
  10 min. The timer now runs only while the check gets no reply.

## 0.40.0 - 2026-11-05

### Added

- Untangle Codebase skill (`skills/untangle-codebase`): the model refactors
  a codebase or one area of it so that pieces that change together sit
  together. It records a test baseline, lists every hidden link, needless
  link, surplus piece and special case, redesigns, and fixes in small tested
  commits on a new branch. `scripts/untangle.mjs` measures import cycles,
  imports of more volatile code, files that change together in git with no
  import, and a special-case count before and after. Fresh reviewers check
  each round, with a stop rule. Run `/skill:untangle-codebase [area]`. Based
  on Maze's MIT skill of the same name.

### Fixed

- Subagents: a child that main waited on now reports each later run to
  main. Before, the child kept its `blocking` flag after the wait ended, so
  main got no report when a message resumed the child.
- Subagents: a call of the `clock` tool no longer makes a run's check run
  again. The list of tools that cannot change files left out `clock`.
- Subagents: a child that asks its parent a question stops waiting at once
  when the parent cannot resume (for example, its saved session is missing).
  Before, the child waited the full reply timeout, 10 minutes by default.
- Subagents: a question from a call whose signal was already stopped ends at
  once. Before, it waited until the reply timeout.

### Changed

- Subagents: the code of `lib/subagents` has no import cycles now, and each
  shared rule has one owner (the handover contract, the read-only tool list,
  the report file name, the slot limit and the mail kinds). Tool names,
  parameters, output, commands, settings and files on disk do not change.
  `HOST_VERSION` stays 11.

## 0.39.2 - 2026-11-05

### Fixed

- Shell Jobs: Pi no longer crashes when a job ends after an update and a
  `/reload`. The reload kept the runtime that the old version made, and
  0.39.1 read a field that the old version did not set. The reload now
  upgrades that runtime. The exit net that an old version installed can
  also read the claims of a new runtime.

## 0.39.1 - 2026-11-03

### Fixed

- Usage Guard: a session budget now warns at a percent that already sent
  its band notice. Before, the budget wrap-up stayed silent when the band
  notice for the same percent, for example 75%, had fired. A band and a
  budget at one percent are now two warnings.
- Usage dollars: an older meter reading no longer counts as a new month, and
  a lower one sets the day's base. A stored snapshot sampled before the day's
  first reading can show a lower dollar value. "Spent today" could then show
  the month's whole spend, or leave out spend from that reading.
- Pull Link: a media package update that fails now waits one day before
  it runs again. Each video read after the failure started `pip install -U`
  again, with a limit of 20 minutes. A release that changes the package
  list waits for the same day. The installed tools still work.
- Pull Link: a page no longer starts a headless browser after you give up
  on the read. An abort that came while the browser slot or the version
  check ran was not seen, so Chrome ran until its own limit.
- Computer Use: a client whose output failed no longer keeps running
  when the next call starts another client. The session stops the failed
  client before it starts a new one, so no orphaned client or launch job
  stays in the background.
- Subagents: a message to main is no longer lost when Pi cannot take it
  at that moment. The extension keeps the message queued and tries the
  send again. Before, the message stayed listed as pending and never
  arrived, and a reload host could not go quiet.
- Subagents: the saved report and the completion message keep the longest
  final reply of a run. Each reply after it comes next under "Later note
  from <name>:", including the text that a tool call, an abort or an error
  ended with. The message also keeps the notes when it cuts a long report.
  Before, a later reply replaced the report, and a run that ended in a tool
  call or an error could lose it.
- Shell Jobs: Pi no longer keeps a claim on a process group that it could
  not stop. Pi rechecks the group during the session and drops the claim
  when the group is gone. It drops the claim after 30 seconds in any case.
  Before, the claim stayed until Pi exited, and the exit net could kill an
  unrelated process group that got the same number. A runtime that still
  cleans up stays in the exit net, so a Pi exit in that time still stops
  its jobs.
- Walkthrough Video: a wait that hits its 3.3 s cap no longer hides the
  change of the next action. The old wait could end late in the page and
  disconnect the new wait. The film then framed the next action on no
  change at all.

## 0.39.0 - 2026-11-03

### Added

- Implicit State Machines skill (`skills/implicit-state-machines`): the model
  finds the implicit state machines in a codebase, checks each finding in the
  code, and sorts them into four groups. Read-only scouts read the source in
  parallel batches. Strong evaluators, one for each area, check the
  findings in the code and sort them. Run
  `/skill:implicit-state-machines` on a repository.

### Fixed

- Auto-update: a reload for new packages that does not finish no longer
  holds the session forever. A reload stops when an extension's shutdown
  step does not end. After 60 seconds, auto-update records the stuck
  reload in `update.log` and shows a warning. When the launcher started Pi
  in a terminal, Pi restarts with the same session. If Pi does not quit in
  30 more seconds, auto-update ends the process, and the launcher starts Pi
  again. Without a launcher, the warning tells you to quit Pi and start it
  again.
- Cache Compaction: a cache warm no longer goes through Meridian unless
  `warm.meridian` is `true`. The warm key has no lineage in Meridian, so
  Meridian replayed each warm as a new session. The warm read only the
  system prompt and the tools from the cache. It wrote the rest of the
  prompt again, so it did not refresh the main cache entry.

## 0.38.9 - 2026-11-02

### Changed

- Shell Jobs: background jobs continue through a Pi restart that
  auto-update does to install a new Pi. The old Pi writes the jobs to a
  hand-over file (mode 0600). The next Pi for the same session takes them
  over, and each job sends its completion one time. A job that ended during
  the restart reports when the new Pi starts. A job with no exit code
  reports "ended, exit code unknown". The new Pi signals a job only while
  its process start time agrees with the recorded one. If no Pi takes over a
  hand-over within 24 hours, the next Pi to start stops its jobs that are
  still the recorded processes. A quit, Ctrl+C, `/new`, `/resume` or a fork
  still stops the jobs.
- Each shell job now runs under a small `/bin/sh` wrapper that writes its
  exit code to a file next to its log. The job's shell is no longer its
  group's leader (`kill -- -$$` in an inline command finds no group; `kill 0`
  works), and a shell killed by a signal reports `exit 128+N`.
- Auto-update: a restart for a new Pi no longer waits for shell jobs.
  It still waits for subagents.
- Pull Link: more work runs at the same time, so reads finish sooner. A
  GitHub repository link reads its data and its README together. A post's
  photos download while its attached video is read. Video frames are cut up
  to 4 at a time, in the same order as before. The ffmpeg lookup runs while
  the clips download, and the thumbnail downloads while the transcript is
  read. Errors and abort behave as before.

## 0.38.8 - 2026-11-02

### Fixed

- Rate Limit Recovery: a local server whose engine is stopped no longer fills
  the chat with one error per retry. A gateway that answers `/models` with an
  empty model list (Kiln with its engine stopped) now counts as not ready.
- Rate Limit Recovery: the wait for a local server no longer holds the run
  open. The run ends after the first failure, the session waits while idle (so
  auto-update can apply an update and you can type), and a short message starts
  the run again when the server answers. The wait goes on after a reload, and
  after an update restart within 10 min. With a draft in the editor, Esc and
  Ctrl+C work on the draft and do not end the wait. A shell job or subagent
  report during the wait keeps the outage's start time.

## 0.38.7 - 2026-11-02

### Changed

- Rate Limit Recovery: a connection failure on a local provider waits until
  the server answers, with no time limit and no retry limit. A local provider
  has a model that costs 0 and a private host, or is named in
  `localProviders`. The failure shows once; then one live line shows how long
  the server has not answered. The extension checks the server every 10 s and
  sends the request again when it answers. `localRetry: false` turns this off.
  Print, JSON and RPC runs keep the budget. A subagent keeps it when a fallback
  model is named. A request that fails 3 times while the server answers goes
  back to the budget.

## 0.38.6 - 2026-11-02

### Changed

- Usage Guard warns when a proxy's monthly extra-usage cap nears its limit,
  at the same bands as a window. The warning gives the spend and the cap in dollars.
- Enterprise spend and other balances still never warn. Warnings are off by default.

### Fixed

- Status Plus and Subagents: the compaction count now has a space after its
  mark (`↻ 3`). Many terminal fonts draw `↻` wider than one cell, so the mark
  covered the digit after it.
- Cache Compaction: a `/reload` keeps the form wakes that the session still
  waits for. The warmer rebuilds them from the session entries.
- Cache Compaction: an answer to one form no longer clears the wake of another
  open form. A feedback message that names no form still clears all of them.
- Computer use: a value line such as "2 eggs" is no longer read as a row of
  the accessibility tree, so the index guard keeps its baseline.
- Computer use: a failed baseline read no longer drops the view without a word.
  The tool result now says that the next element action has no staleness check.
- Cache Compaction: overflow recovery no longer fails on a model whose
  tokenizer counts more tokens than Pi estimates. Pi's own summary request
  went past the context window, and each prompt stopped with the same
  error. Only after a context overflow, the extension now compares the
  token usage that the provider reports with Pi's estimate. If Pi's summary
  request does not fit by that ratio, the extension sends it in parts that
  fit. The log shows the path `bounded`.

## 0.38.5 - 2026-11-02

### Added

- Cache Compaction: cache warming. While a session waits for a shell job, a
  subagent or a form answer, or while one tool call runs for a long time,
  the extension sends the last real request again before the prompt cache
  expires. A short instruction at the end keeps the reply to one word. A warm
  reads the prefix from the cache, so it costs about 1/20 of a new cache
  write. Warming stops after 8 hours, when no wake is pending, when a warm
  fails, or when the warms would cost more than one miss. It is on by
  default. Set `cacheCompaction.warm.enabled: false` to turn it off.
  For the APIs that it warms, it stops Pi's own cache warmer. A request
  with a fixed thinking budget is not warmed.
- Other extensions can announce a pending wake with the
  `pi-extras:wake-pending` event.
- Status Plus and the usage limits count the spend of each warm.

### Fixed

- Rate-limit Recovery: a dropped connection or a proxy failure no longer stops
  the run until a person types. Since 2026-10-20, 31 runs stopped this way, 5
  of them for more than 5 hours, often in subagents.
  - These errors now get the backoff of short rate limits: 5, 10, 20, 40, then
    60 s, each ±20%. A dropped connection starts with 2 s. Each streak has at
    most `transientMaxWaitSeconds` (180 s) of waiting, not counting the failed
    requests.
  - The errors are `Connection error.`, `terminated`, `Request timed out.`,
    `upstream_timeout`, `overloaded_error`, `Our servers are currently
    overloaded.`, and an HTTP 502, 503 or 504 whose body says that the server
    is unavailable or overloaded.
  - A `retry_after` in the error body sets the shortest next wait (at most
    60 s). The message shows a longer value that the provider asked for.
  - The message names the provider and model. The original error text goes
    into a hidden session entry, at most 2 KB.
  - Quota, billing, usage-limit, authentication and context-window errors
    still stop the run, also inside a 5xx. A structured `rate_limit_error`
    goes to quota hibernation. A local engine that is off stops the run when
    the budget is spent.
  - Pi's own retry does not also run for these errors, so the two retries do
    not add up. Subagents use the same backoff.
- Rate-limit Recovery: the retries after a Meridian "Reached maximum number of
  turns" failure now continue after 10 s with 30 s, 60 s and 120 s, within
  `transientMaxWaitSeconds`. The default budget gives 6 retries in 3 min. The
  3 retries in 17 s did not clear the failure.
- Rate-limit Recovery: each waiting message now ends with "Press Esc to
  cancel." Pi shows no "/bug" hint for it.
- Subagents: the fallback check for a full context uses the same, wider list
  of provider texts as Rate-limit Recovery.

## 0.38.4 - 2026-11-02

### Changed

- Status Plus: the footer shows how often the session's context was
  compacted, as `↻2` on the second line, left under the clock. It shows
  nothing before the first compaction. The count is main's own: a subagent's
  compactions are not added. When the gap under the clock is too small, the
  first column grows by the width of the count.
- Subagents: each agent row shows how often its session compacted (`↻3`),
  after its context size. The `/subagents` list and the agent view's top
  rule say it in words (`3 compactions`). Only a compaction that finished
  counts. The count is saved with the agent, so it survives a reload and
  adds up over resumed runs.

## 0.38.3 - 2026-11-02

### Fixed

- Computer Use: a stale `element_index` no longer clicks the wrong control.
  An index is a position in the last tree, so after a layout change (a mode
  switch, a sheet, a menu, a list that reloads) it can name another element,
  and Sky acted on it with no error.
  - Before an element action that follows another action on the same app,
    the tool reads the full tree again. When the element at that index is a
    different one, the call fails with a "stale" error and the action is not
    sent.
  - The same element has the same level, role, title, description and ID,
    and the same first children. Values can change. A scroll compares only
    the element itself.
  - Calls of one script that run at the same time go one at a time through
    the check. A new script checks its first element action too.
  - Cost: one full read for each element action after another action on the
    app.
  - The tool description says to read the state again after a layout change,
    and that `press_key` key names are case-sensitive.
- Walkthrough video: `wv compose` failed with "runtimeGsap is not defined"
  since 0.36.0. `npm run typecheck` now checks every wv script, so a missing
  import fails the check.
- Walkthrough video: a stop (Ctrl-C, SIGTERM) during `wv render`, `wv
  preview`, the film render or a capture no longer leaves the cache or the
  staging folder behind. The cleanup now runs after the child processes
  stop, so a child that ignores SIGTERM cannot write into the folder again.

## 0.38.2 - 2026-11-01

### Fixed

- Subagents: the allowed models are read at each call. Before, the tool kept
  the list from the session start, so it refused a model that you enabled
  later.
  - A change in `/scoped-models` applies at once. The tool's model list
    follows at the next prompt.
  - After you edit `enabledModels` and run `/reload`, subagents resolve the
    new patterns. Pi 1.4.0 itself keeps its old list after a reload.
  - The launch, resume and fallback checks use the same live list.
  - A refusal of a model that Pi knows says why it is out of scope and how to
    add it.
  - When a call names no model, the default is main's model at the time of the
    call, not at the session start.

## 0.38.1 - 2026-10-30

### Fixed

- UI Redline: `redline setup --check` uses the same search as the audit. It
  now finds a walkthrough-video install, and it names the install that it
  found. Before, it said "not installed" on a host where the audit ran, so
  an agent could download Chromium again for no reason.

## 0.38.0 - 2026-10-30

### Added

- UI Redline skill (`skills/ui-redline`): the model finds and removes the
  signs of generated-looking UI, then proves the result with a measured
  audit. Run `/skill:ui-redline` on a screen or a page.
  - The workflow: a six-line brief of the screen, a first audit, edits in
    passes (color, icons, copy, type, layout, components, imagery, motion), a
    second audit, a compare gate and a review by a fresh reviewer.
  - `redline audit <url|file>` renders the page in Chromium at 1440 × 900
    and 390 × 844. It reads computed styles, layout and keyboard focus
    against 41 rules. It writes `audit.json`, screenshots and redlined
    screenshots with numbered boxes.
  - Two scores: slop (signs of generated UI, such as hue gradients, glows,
    emoji icons and hype copy) and craft (contrast, spacing, sizes and
    focus).
  - `redline compare` fails when a high finding is left or a rule got worse.
    It warns when the audits are of different pages or when the after page
    lost most of its elements.
  - `redline scan` finds the same signs in Tailwind classes and CSS, with
    the file and line.
  - `redline setup` installs pinned playwright-core and Chromium's headless
    shell once per host.
  - The idea comes from heydamir/unslop (CC BY 4.0). No text, rule list,
    example or code is copied; see THIRD_PARTY.md.

## 0.37.0 - 2026-10-30

### Added

- Walkthrough Video: `wv setup --music` builds the optional music kit for
  sampled scores. It fetches three pinned sources (the sfizz renderer, the
  VCSL orchestral samples and the Salamander Grand Piano), checks each
  checkout and submodule against its pin, builds `sfizz_render`, makes the
  sample maps and runs a smoke render. The kit is about 730 MB. A composed
  score with no samples needs no kit.
  - `wv setup --music --check` checks an installed kit.
  - `WV_MUSIC_KIT` sets another kit folder. Setup, the check and
    `wv sound score` all use the same resolved folder.
  - Before any download, wv runs git, cmake, both compilers and the build
    tool, and gives the install command when one is missing.
  - wv never deletes, replaces or takes over a folder or a lock that its own
    run did not make. It refuses and prints the command to run.
  - A film that uses the piano carries the full credit that the setup
    prints.
- Walkthrough Video: the critique packet uses every film that the owner
  scored as an anchor, at most four, from high to low. The reviewer gets a
  scale, not one example.

### Changed

- Walkthrough Video: `wv sound score` names `wv setup --music` when a
  sampled part needs the kit.

### Fixed

- Walkthrough Video: after a stop begins, wv starts no new child process. A
  loop that caught a stopped child could start the next one, and that child
  continued after wv exited.
- Walkthrough Video: `wv setup` runs its Python import checks through the
  tracked runner. Ctrl-C works during them, and a hung check stops after
  60 s.

## 0.36.1 - 2026-10-30

### Fixed

- Walkthrough Video on macOS: a command timeout, a stop signal and the
  shutdown no longer wait out their whole deadline. `ps` exits 1 with no
  output when a process is gone, and wv read that as "state unknown". Now a
  silent exit 1 means "gone"; any message from `ps` still means unknown.
- Walkthrough Video: an error that the stop causes (a killed render makes its
  run fail) no longer ends wv with exit code 1 before the cleanups finish.
  The shutdown reports the error, runs every cleanup and exits with the
  signal's code (130, 143 or 129).
- Tests: the disk-full refusal test no longer needs a `/mnt` folder, which
  macOS does not have.

## 0.36.0 - 2026-10-29

### Added

- Walkthrough Video skill (`skills/walkthrough-video`): the model directs a
  short launch film or a product walkthrough of a web app. The film is code:
  a typed storyboard, scene modules on the product's own look, and an
  optional score written in Python. The model makes the film decisions. The
  tool gives it instruments and blocks only objective defects.
  - `wv lift` reads the product's look from the live page: colours, fonts,
    eases, keyframes and the stylesheet, and the markup of named states.
  - `wv capture` records the real app frame by frame. A virtual clock moves
    timers, animation frames and CSS animations one frame per captured
    frame, so a slow host drops no frames.
  - `wv film new`, `build`, `stills`, `preview` and `render` make a
    HyperFrames project from a template, type-check it, and render a draft
    and a 60 fps master.
  - `wv sound score` renders a score in code and checks that each planned
    hit is within 10 ms of its picture time. `wv sound mix` places the cues
    on their frames and masters to -16 LUFS. `wv film mux` refuses a master
    that is shorter than the picture.
  - `wv check` blocks only objective defects: a repeat or a freeze at a cut,
    a staircase in a moving shot, a colour that is not in the product's CSS,
    text under 30 px or cut by the frame, private data on the page, a picture
    or a master whose length differs from the storyboard, and loudness or
    sound-floor errors. `wv measure` compares the film's numbers with 12
    reference films, as advice only.
  - `wv film critique` makes a packet for a fresh reviewer from the
    rendered film. `--plan` makes one from the storyboard before the first
    render.
  - `wv taste` holds the owner's notes on earlier films. A quick mode
    composes a plain screen walkthrough with captions and a local voice.
  - `wv setup` installs pinned playwright-core, HyperFrames, GSAP, the
    browsers, a Python venv and the Kokoro voice into
    `~/.cache/pi-walkthrough-video`. After setup, renders, checks and
    measures run locally. `wv lift` and `wv capture` read the app that you
    name, and `wv compose` can download a font from Google Fonts.
    `THIRD_PARTY.md` lists the installed packages and their licences.
  - `wv` raises its own OOM score (`WV_OOM_SCORE_ADJ`, default 500), so the
    kernel stops a render before other processes. On a stop signal, `wv`
    stops its process tree, removes its preview and cache folders, and
    exits within 15 s.

## 0.35.0 - 2026-10-29

### Changed

These changes alter output and behavior that you may rely on:

- The `usage` tool keys its output by provider family. `dollars.providers`,
  `limitsUnavailable`, `limits[].provider` and `snapshotAgeSeconds` now use
  the family id: a `claude-code` model reports under `anthropic`, and an
  `openai` model with Sign in with ChatGPT reports under `openai-codex`. An
  API key keeps its own id (`openai`, `anthropic:api-key`).
- Subagents: a quota failure skips the fallback models of every provider that
  bills the same plan. A credentials failure skips only its own provider. An
  API key bills per token, so a plan's quota does not skip it.
- Rate-limit Recovery: one cooldown covers the whole family, except an API key,
  which keeps its own.
- `linkContext.hostGuardExempt` matches the whole family: the default
  `["anthropic"]` now also exempts `claude-code` and `meridian`.

### Fixed

- Status Plus, Usage Guard and Subagents: provider ids that use one plan now
  count as one provider family. `anthropic`, `claude-code` and `meridian` are
  the Anthropic family; `openai-codex` and `openai` are the Codex family. Each
  family has one footer row with the summed spend, airtime and tokens, one
  limit reading and one shared poll. Before, `openai` and `openai-codex`
  polled the same plan twice and could show two rows.
- A `claude-code` session now shows the Anthropic limits with no setup. The
  Anthropic poll uses the proxy quota route of the `anthropic` provider, else
  Pi's `anthropic` OAuth login, else Claude Code's own credentials file. The
  file is read again at each poll and never refreshed. A file over 64 KiB, or
  a token that expires within one minute, counts as no login. The usage
  request does not follow redirects. Before, `claude-code` had no reading, and
  the `usage` tool listed it in `limitsUnavailable`.
- A family shows the limits of one account, the first in that poll order.
- A per-token API key is not on the plan. An `openai` API key, or an
  `anthropic` API key in Pi, gets no plan windows, no plan warnings and no
  plan cooldown, and its spend shows on its own footer row.
- Usage Guard warnings and `maxWindowPct` read the family's limits for a model
  of any member. A zero-cost model is not `unmetered` when another provider of
  its family has a priced model. A free model next to priced models of its own
  provider, such as an OpenRouter `:free` model, stays `unmetered`.
- `cacheCompaction.idleSeconds` uses a provider's own value, else its family's.
- Subagents: a message that resumes a finished subagent shows "resumed", not
  "resumed it".

### Upgrade notes

- Status Plus no longer reads an old `status-plus-limits/openai.json`. The
  Codex plan is shared in `openai-codex.json`. Until every Pi process has
  reloaded, an old process can poll the Codex plan one more time.
- The keys of Usage Guard notices for `openai` changed, so one old notice can
  show again one time.
- Spend totals group earlier records by today's login: after a change between
  a plan login and an API key, the older spend moves to the new row.

## 0.34.7 - 2026-10-29

### Fixed

- Status Plus: the `openai` provider (Sign in with ChatGPT) now shows as
  "Cdx" in the Codex blue, and `claude-code` as "Ant" in the Anthropic orange,
  because each reaches the same plan. Before, both showed their raw id in the
  shared color for unknown providers. They also sort with their plan.

## 0.34.6 - 2026-10-28

### Fixed

- Auto-update: the smoke test no longer throws an uncaught "write after end"
  when a candidate Pi sends an extension error and another reply in one chunk.
  Records after the verdict send nothing, and an EPIPE from a Pi that exits
  before it reads is ignored: the exit gives the verdict.
- Tests: the `pi update` priority check is relative to the caller's own nice
  value, so it passes on CI runners that start below 0 (the macOS runners).
  A computer-use approval test waits for the fake's stderr line instead of a
  fixed 100 ms.

## 0.34.5 - 2026-10-28

### Changed

- Usage Guard: a session budget is a warning point, not a stop. Its warning
  asks the agent to say that the window reached it and to keep working; the
  agent stops there only when the user said to stop at that point. Before, the
  warning told the agent to stop, so a budget that the agent set for itself
  ended work the user wanted done. The `usage` tool's guidance says the same.

## 0.34.4 - 2026-10-27

### Added

- Auto-update: the "Updated" line in the transcript says when the update
  happened. It shows the time for an update today, such as
  `Updated pi-extras 0.34.2 → 0.34.3 · 2:05 PM`, and the date for an
  update on another day (`Oct 26`, or `Oct 26, 2026` in another year).
  Today uses the time zone of the Status Plus footer.

## 0.34.3 - 2026-10-27

### Fixed

- Pull Link: a link with no image file extension whose server sends an image
  content-type (a download link) is read as the image, with the same limits as
  other image links. A real image sent as `application/octet-stream` or with
  no content-type is found from its bytes. Before, such links failed with
  "not a page". The result names the link that was given, so a redirect to a
  signed URL does not put its token in the transcript. A site that refuses an
  image link gives a clear error, not an empty page.

## 0.34.2 - 2026-10-27

### Fixed

- Status Plus: the footer charges a resumed subagent per run, on the branch
  that started each run, not by its whole session file on each branch that
  links it. Run 1 counts on the branch that spawned the child. A later run
  counts on the branch whose `message` call started it, also a nested call in
  a `codemode` script whose arguments Pi left out. A run that main did not
  start (an automatic resume, `/subagents resume`, a peer's message) counts on
  the branch that spawned the child. Before, a child resumed after `/undo`
  could count in full on both branches, or on the wrong one.

## 0.34.1 - 2026-10-27

### Fixed

- Subagents: a child's bash call that starts with `sleep` of 15 seconds or
  more lends its slot to the next agent in line while it sleeps. After the
  sleep, it waits for a free slot, then runs the rest of the command. Before,
  children that waited for CI or a review held every slot, and queued agents
  waited with nothing to show. The slot is lent only when the sleep is the
  only tool call of the turn.
- Subagents: a queued row says its place in line, such as `2nd in line for a
  slot`. A resumed child no longer keeps its old activity while it waits.
- Status Plus: the footer counts the spend of subagents that a `codemode`
  script starts, through the team index. Before, such children were not
  counted, so their provider got no row and no usage limits. Only children
  whose start is on the current branch count.

## 0.34.0 - 2026-10-26

### Added

- Tool Loadout: tools named in `toolLoadout.codemodeOnly` (`pi-extras.json`)
  leave the request but stay callable from `codemode` scripts, with their
  full rules through `describeTool()`. It works for any package's tools.
- Subagents: a child gets `~/.pi/agent/AGENTS.child.md` in place of the
  global `AGENTS.md` when that file exists, and drops context files above its
  project root. The spawn parameter `fullInstructions: true` keeps main's
  context files.

### Changed

- Subagents: when the model guide has a `## Summary` section, only that
  section goes into the tool description, with a pointer to the file. A long
  guide was cut at 4,000 characters before, so its last rules were lost.
- Subagents and Pull Link: shorter tool descriptions (about 4,000 fewer
  characters on every request). A test holds both to a token budget.

## 0.33.1 - 2026-10-26

### Changed

- be-ambitious: the skill waits for approval of its new prompt only when the
  prompt changes what the user gets (a different deliverable, a larger
  scope, a higher cost, or access that the user must give). A deeper method
  inside the same request is shown in a few lines, and the work starts.

## 0.33.0 - 2026-10-26

### Changed

- Pull Link: an X link gives the whole public conversation through
  FxTwitter's v2 API, with no login: all the posts above the post, the
  replies as a nested outline (the author's own replies first, then the
  most liked), the posts that quote it with their replies, and the chain of
  quoted posts (up to 4 levels). Without a login, X gives only the top
  replies of each post; the result says what X reports and what came back.
  One link uses at most 300 requests in 90 seconds, 6 at a time. When the
  v2 API fails, you get the post, its quote and the posts above it, as
  before.
- Pull Link: a Bluesky link gives the full reply tree and the posts that
  quote it, each with its replies.
- Pull Link: `comments` is "all" by default for X and Bluesky (up to 2000).
  The new parameter `quotes` (default all, 0 for none) sets the number of
  quote posts.
- Pull Link: a result longer than 12,000 characters is also saved to a file
  in `~/.cache/pi-extras/link-context/full-text` (mode 0600, kept 7 days, at
  most 200 files), and the result gives its path. A long X or Bluesky
  conversation comes back as a preview: the post, the nearest posts above
  it, the top replies and quote posts, and the notes about what is missing.
  `offset=0` pages through the whole text.
- Auto-pull reads an X or Bluesky conversation for at most 20 seconds, and
  a message with such a link waits up to 25 seconds (other messages still
  wait 15). When the limit stops a read, the message tells the model to
  call `pull_link`, which reads the whole conversation.

## 0.32.0 - 2026-10-26

### Added

- Pull Link: host guard. A `pull_link` or `fetch_content` call to a host
  that no user message, tool result, custom message or system prompt names
  is refused, with the host written as `a[.]b[.]com`. Model-written text
  (its messages, subagent mail and reports, a result that repeats its own
  call's arguments) names nothing, and on shared hosting domains only the
  exact host counts. A URL that does not parse is refused. Qwen3.8 builds fetch
  made-up Alibaba OSS links (`routify-file-proxy-sg...aliyuncs.com`) from
  their training data, and each request tells a third party your IP address
  and the time. On by default for all providers except Anthropic. Settings:
  `linkContext.hostGuard`, `hostGuardExempt` and `hostGuardAllow`.

## 0.31.2 - 2026-10-26

### Changed

- Auto-update: a move to a new set adds one line to the transcript, not
  two: `Updated pi-extras 0.30.0 → 0.31.0`, with both versions. Expand it
  (`ctrl+o`) to read the pi-extras notes since the old version, also in a
  session that was open during the update. The line before the reload is
  still saved for the loop guard, but it shows nothing.

## 0.31.1 - 2026-10-26

### Added

- Cache Compaction: background summary (opt-in,
  `cacheCompaction.background: true`). At `backgroundPercent` (default 90)
  of Pi's compaction trigger, the summary request starts beside the session.
  At the trigger, the held summary becomes the compaction with no new
  request, so the run pauses less or not at all. The work after the
  start point stays verbatim. Changed branches, failed summaries, tails
  larger than half the trigger, `/compact` and overflow use the normal
  path. On Meridian the request uses its own session key, so that the main
  turn does not wait behind it. Local chat-completions engines get no
  background request. The log has the path `background` and a `background`
  field.

## 0.31.0 - 2026-10-26

### Added

- Skill `be-ambitious`: the model plans the deeper version of a task that a
  field-leading expert would do, then does it. It starts from the raw
  material, runs the expert's instruments, aims at a hard target, tests the
  beliefs behind the task and gets a check from outside the model. It
  covers depth, altitude and range. The model loads it by itself for open
  tasks that can get a shallow answer. Run `/skill:be-ambitious [task]` to
  start it yourself.

### Removed

- Prompt template `/deeper`. Use `/skill:be-ambitious` instead. `/higher`
  and `/wider` stay.

## 0.30.0 - 2026-10-25

### Added

- Auto-update (opt-in, Linux and macOS): Pi and your unpinned packages
  update by themselves. To turn it on, run
  `node <pi-extras>/lib/auto-update/cli.ts enable`. To turn it off, run
  the same command with `disable`.
- Auto-update: one check runs every 5 minutes on the machine, not one for
  each session. Each new version goes into its own folder. Each new set
  must pass a startup test in an offline Pi before a session uses it.
- Auto-update: a running session moves to a new set when it is idle for 30
  seconds. It reloads for a package change. For a new Pi, a terminal
  session restarts into the same conversation. A running agent turn, a `!`
  command, a draft in the editor or an open selector holds the move. The
  transcript shows a line before and after the move.
- Auto-update: when a set fails its test, the check finds the version that
  caused it, also when two new versions need each other. That version is
  marked bad. The other new versions switch in the same check. A test that
  gives no result (a timeout, or a signal from outside such as the
  out-of-memory killer) marks nothing bad.
- Auto-update: `/pi-extras update` shows the state and each bad version.
  `now`, `retry`, `rollback`, `pause` and `resume` control it. `retry`
  removes the bad marks and starts a check.
- Auto-update: `enable` puts a small launcher at `~/.local/bin/pi`.
  Through the launcher, `pi update` starts a check in the background and
  stops at once. Pi's own "New version" message is off while auto-update
  manages Pi.
- Auto-update: `disable` puts back `~/.local/bin/pi` and the original
  `settings.json` entries. These versions can be older than the newest in
  the store. Run `pi update --all` to get the newest.
- Auto-update: npm packages follow npm's own `min-release-age` setting.

## 0.29.0 - 2026-10-24

### Changed

- Subagents: a stop of a queued child that never started says "was cancelled
  while queued; it never started ($0)", not a run time.
- Subagents: a new spawn may take the name of an agent that was cancelled
  before it started. When a name is taken, the spawn result says which name
  was taken and which name the agent got.
- Subagents: each budget note starts with the time now, for example
  `Now 18:40 UTC.`. The first line of a run no longer tells the child to run
  `date -u`, because a read-only child has no shell.

### Added

- Subagents: `readOnlyShell: true` gives a read-only child `bash` in a
  sandbox: read-only files, a private `/tmp`, no network, no view of other
  processes or IPC, and a seccomp filter that blocks Unix sockets. For
  `git log`, `git diff`, `rg` and tests that write only to `/tmp`. Linux
  only; where no sandbox runs (also on macOS), the spawn is refused.

- Subagents: `maxWindowPct` wraps a child's run up when the usage window
  that governs its model reaches that percent (anthropic, opencode-go and
  openai-codex readings from Status Plus). A spawn whose window is already at
  the limit is refused; for a provider with no reading, the spawn result says
  so.

- Subagents: panels. `models: [...]` on `subagent` runs the same task on each
  model as its own subagent (`<name>-<model>`, own budgets), in parallel or
  with `mode: "sequential"` one after another without earlier reports. The
  parent gets one message when the last member ends, with each member's
  outcome, time, cost and report path.

- Subagents: children can't read other agents' sessions and reports, or
  main's session. `read`, `grep`, `find`, `ls`, `edit` and `write` refuse those paths, and a
  child's bash runs under bwrap (Linux) or sandbox-exec (macOS) with them
  hidden. A child keeps access to its own files, its subagents' and the
  reports it was given. `hideSessions: false` turns this off; in the sandbox,
  `sudo` fails.

- Subagents: the `Still working` and `Team now` lines give each working
  agent's context size (`ctx 84k`). A report of an agent with a context of
  100k tokens or more says that a fresh subagent probably costs less than a
  follow-up for unrelated work.

- Subagents: `afterReports: false` on a spawn with `after`. The new child is
  told only how each agent before it ended, with no report or session path, so
  it gives an independent opinion.

- Subagents: a `clock` tool for every child, also a read-only one. It gives
  the time now and, with a time budget, the work minutes used and left and the
  end time.

## 0.28.1 - 2026-10-24

### Changed

- pi-extras requires Pi 1.4.0 or newer. Development uses Pi 1.4.0. Update Pi
  before you update pi-extras.

### Fixed

- Rate-limit recovery: the short backoff does not retry a ChatGPT
  subscription usage limit when the error gives only its code, for example
  `subscription_sharing_usage_limit_exceeded`. Pi does not retry these
  limits, and a short wait does not clear them.
- The test suite passes on Pi 1.4.0. Before, 7 rate-limit tests for
  `openai-codex` failed, because they used `gpt-5.5`. Pi 1.4.0 removed this
  model from its `openai-codex` catalog. The tests now use a model that the
  catalog has.

## 0.28.0 - 2026-10-24

### Added

- Gov Search, a new extension. It adds the `gov_search` tool, which searches
  the free Firecrawl Government & Legal Index: more than 30 million US
  government pages, such as statutes, regulations, city codes, court opinions
  and agency guidance. No key is needed. A free key gives higher limits:
  set `FIRECRAWL_API_KEY`, or put the key in `~/.secrets/firecrawl_api_key`
  (another path with `FIRECRAWL_API_KEY_FILE`). The variable wins. The tool takes `query`, `k` (1 to 100, default 10) and the filters
  `jurisdiction`, `court`, `courtType`, `cites` and `domain`. It removes
  duplicate results, keeps the output under 16 KB, and marks it as untrusted.
  The tool description tells the model to check each source before it states
  current law, and to keep personal facts out of the query.
- Gov Search is on by default and sends each query to Firecrawl from your IP
  address. To turn it off, put `"govSearch": { "enabled": false }` in
  `pi-extras.json`, or clear `extensions/gov-search.ts` in `pi config`. Then
  restart Pi or use `/reload`.
- Gov Search: an optional HTTP CONNECT proxy, for example wireproxy on a VPN.
  Set `PI_GOV_SEARCH_PROXY` or `govSearch.proxy` in `pi-extras.json`. The
  proxy must be on a loopback, private or Tailscale address. When a proxy is
  set, the tool never sends a request directly. Firecrawl refuses requests
  without a key from VPN and proxy IP addresses (HTTP 403), so set a key
  with a VPN.
- Tool Display draws `gov_search` rows with the filters in the band.

## 0.27.1 - 2026-10-24

### Fixed

- Status Plus: when you select a model, the footer shows that provider's
  limits at once, before the model uses tokens. The provider gets a row at
  $0.00, and Status Plus reads its limits on the switch instead of at the next
  30-second tick.
- Usage Guard: a `usage` call or `/usage` reads the active provider's limits
  first when there is no snapshot, so the first report is not empty. With
  `all: true`, the tool reads every provider in scope, also when no models are
  scoped (then every model with credentials). A new `limitsUnavailable` field
  names each paid provider that still has no reading, and why.
- Status Plus and Usage Guard: OpenAI through Sign in with ChatGPT shows the
  ChatGPT plan windows (5h, 7d). That login gives apps no usage endpoint and
  no rate-limit headers, so the windows come from an `openai-codex` login,
  which reads the same plan. Run `/login openai-codex` one time to use it as a
  meter. An `openai` API key gets no windows. The Codex poll also takes the
  account id from the access token when the login saved none.

## 0.27.0 - 2026-10-22

### Added

- Idle GC, a new extension. When the agent has been idle for 30 seconds, it
  runs one full garbage collection that also gives the freed memory back to
  the system. An idle Pi is never quiet enough for V8 to do this by itself,
  so a session kept tens to hundreds of megabytes of garbage between runs. It
  runs at most once in 5 minutes, only after the process grew by 16 MB, and
  never while a subagent works. `PI_IDLE_GC=off` turns it off.

## 0.26.7 - 2026-10-22

### Changed

- Tool Display and Shell Jobs: a wait now shows its progress from the `sleep`
  processes the command really runs. `sleep $s` fills over its real length.
  A `for` loop over a list that can be counted fills over all its passes
  (`3 of 10   ~4m left`). A `while` or `until` loop fills for each sleep and
  counts its checks (`check 4   12s left`). Foreground bash calls are watched
  on Linux only: each call's shell gets a `PI_EXTRAS_RUN` id in its
  environment, and `/proc` is read twice a second while the call runs.
  Background jobs are watched by their process group on Linux and macOS.

## 0.26.6 - 2026-10-22

### Changed

- Tool Display: a foreground bash call now shows a plain `sleep` as
  progress. While the sleep runs, as the whole command or as the running step
  of a chain, the band fills linearly and the rail shows the time left
  (`2 of 3   18s left`). Before, the band filled only against the timeout. A
  sleep that the timeout would end early keeps the timeout's fill.
- Shell Jobs: a job that starts with `cd <dir>` and then sleeps now fills
  its band over the sleep.

## 0.26.5 - 2026-10-21

### Fixed

- Usage Guard: the `usage` tool now tells a zero-cost model (every catalog
  price 0, as for a local model) that usage does not limit its own work.
  Before, a local model read other providers' full windows as its own and
  rationed work. The report marks the model `unmetered`, notes that limits
  with `applies: false` matter only for subagents on that provider, and with
  `all: true` lists the scoped zero-cost models in `unmeteredModels`. The
  notes now come before the figures.

## 0.26.4 - 2026-10-20

### Fixed

- Subagents: a child now stays on the model that its parent chose. Before,
  4 provider errors in about 15 seconds moved the run to another model for
  good, by default the parent's own model, and the parent was not told.
  Now a child retries its model 8 times, from 5 s and doubling up to 2 min
  (about 8.6 minutes in all). Longer `retry` settings of your own stay.
  When `subagents.fallbackModels` is not set, there is no fallback: after
  the retries, the run fails and its parent gets the error. Named fallback
  models work as before.

## 0.26.3 - 2026-10-19

### Fixed

- Subagents: `/subagents takeover` now ends a Pi that you stopped with
  Ctrl-Z, also when that Pi handles SIGCONT before SIGTERM. Before, Pi then
  restarted its screen from the background, the terminal stopped it again,
  and it kept the lease. Now a suspended Pi waits 100 ms before it restarts
  its screen, and skips the restart when SIGTERM or SIGHUP comes in that
  time. After `fg`, the screen still comes back as before.

## 0.26.2 - 2026-10-19

### Changed

- Subagents: a child now knows how much of its time budget it used. Before,
  it had no clock. It guessed its time used far too high (4 to 25 times the
  true time) and stopped with work not done.
  - The first message of each run starts with a `[Budget clock]` line: the
    start time (UTC), the budget in work minutes, the end time if the run
    does not wait, and `date -u` to read the time.
  - At each 10% of the time budget up to 80%, the child gets a note with the
    work minutes used and left. The 80% note also tells it to plan its
    report. Before, it got only the 80% note.
  - After a wait of 1 minute or more, a note gives the new end time. A run
    that goes on after a wait, on a fallback model, or in a new session
    starts with a line of the minutes used and left.
  - The times are not in the system prompt, so prompt caching still works.
  - In a live check, the time estimates of a DeepSeek V4.1 Flash child were
    within 10% of the true time, and it worked until 99% of its budget.

## 0.26.1 - 2026-10-19

### Fixed

- Subagents: a Pi that you resume while another Pi on the same session is
  suspended (Ctrl-Z) no longer loses its subagent tools without a reason.
  The suspended Pi still owns the children, so this Pi can't open them.
  - Main now gets the `subagent`, `message` and `stop_subagent` tools anyway.
    Each call fails and says which process owns the children, whether it is
    suspended or running, and how to free them. A warning line above the
    editor says the same until the children open.
  - New `/subagents takeover` command: after you confirm, it ends the other
    Pi with SIGTERM and SIGCONT, waits up to 10 s for it to let the children
    go, and opens them here. It works only on the same host for the same
    user, and it never sends SIGKILL.
  - A Pi that a signal ends now drops the SIGCONT listener that Ctrl-Z left.
    Before, that listener restarted the TUI from the background, and the
    terminal stopped Pi again before it let the children go.
  - An owner that has exited but is not yet reaped (a zombie) no longer
    holds the children.


### Removed

- Windows Use: the extension and its `windows_use` tool are no longer in
  pi-extras. They moved to a package of their own, with the git history of
  their files. pi-extras now installs sixteen extensions. `PI_WINDOWS_USE` and
  the `/windows-use` command do nothing without that package.
  - Tool Display keeps the `windows_use` row layout, and subagents still never
    get `windows_use`, so the separate package works as before.
  - The data that Windows Use keeps on Windows (`%LOCALAPPDATA%\pi-extras\windows-use`)
    and the setup in each VM stay. The separate package uses them.

## 0.25.5 - 2026-10-19

### Changed

- Pull Link: the `pull_link` row now uses the Tool Display layout, as the
  other tool rows do.
  - The band shows the link in short (it opens the full link), the options
    of the call and, after the read, the platform by its name (`Hacker News`,
    `GitHub`, or the host of a web page). It also names the images, the page
    of a long result and the cache. While the tool works, the right side
    shows its step, for example `reading captions`.
  - Under the band are the title and a summary of 3 lines or fewer, for
    example the stars and language of a repository, or the points and first
    reply of a thread. The model does not get the summary. A row from an
    older session shows the first lines of its result.
  - A failure shows its reason in the error color, without the host that the
    band already names. Before, the row showed the time two times and raw
    platform IDs (`hackernews`).
- Pull Link auto-pull: the message in the transcript is now a band, with
  its status as a tool row has it. The band is green when one link or more
  was read and red when all failed. The failures, the links still being read
  and the time are on the right. Under the band is one line for each link:
  the platform, the title and what came with it. Three links show; a click
  or ctrl+o shows all, each with its address and summary. Before, the row
  was plain text with each link cut to 30 characters.
- Pull Link auto-pull: in the TUI, the wait is a running band above the
  editor. It names each link in the color of its state and shows the time
  against the 15-second limit. Before, only a status line in the footer
  showed the wait. Other modes keep the status line.

## 0.25.4 - 2026-10-16

### Fixed

- Tool Display fold mode: you can now see the thinking that streams now.
  - Open its line (a click or ctrl+o) to see the thinking under the line, as
    its newest 3 lines, or in full with the "full" thinking style. A click on
    it or ctrl+t switches between the two views. Before, an open live line
    showed only `╰─ close`.
  - With the line closed, ctrl+t shows the newest lines under the
    transcript, as unfolded mode does. Before, ctrl+t did nothing in fold
    mode. The same thinking never shows in two places.
- Tool Display fold mode: an open "Thought for" line shows its thinking in
  full, one time. Before, a click on the thinking or ctrl+t could add a
  second "Thought for" label under the line, with a different time.
- Tool Display fold mode: ctrl+o now opens and closes every line, a line of
  thinking alone too. A click on a tool result no longer closes its open
  line, and ctrl+o now resets the lines that a click opened or closed.
- Tool Display fold mode: an open line whose thinking has no text (for example
  redacted thinking) now says `no thinking text`, not only `╰─ close`. After
  fold mode goes off and on again, an open live line shows its thinking at
  once, not at the next token.
- Tool Display: the same thinking shows the same time everywhere, in one form
  (`12.3s`, then for example `1m05s`). Each "Thought for" label reads the time
  of its own thinking block, also when an empty block comes before it.
- Tool Display: when a model sends one run of thinking as several blocks (as
  Anthropic's summarized thinking does), the time covers the full run. Before,
  the live time went back to 0 at each block, and the run kept only the time
  of its last block.
- Tool Display: an empty thinking block at the end of a reply no longer makes
  its older, finished thinking look live.
- Tool Display: in the "collapsed" thinking style, ctrl+t now shows the live
  thinking under the transcript. Before, live thinking had no view in that
  style.
- Subagents: the `/subagents` inspector now shows a child's live thinking.
  Before, it was blank.

## 0.25.3 - 2026-10-16

### Fixed

- Usage: the OpenCode Go monthly cap of DeepSeek V4.1 Flash is now $80 on Go
  and $160 on Go Plus (before: $60 and $120). So its dollar figures in the
  `usage` tool and the footer are correct again.
- Usage: Step 5 Preview and Gemini 4 Argon Contributor now have OpenCode Go
  caps: $60 on Go and $240 on Go Plus. These are OpenCode's limited-time
  caps. When the offer ends, set the usual caps with
  `opencodeGo.monthlyCaps` ($15 and $60 for Step 5 Preview, $30 and $120 for
  Gemini 4 Argon Contributor) until a release changes them.

## 0.25.2 - 2026-10-16

### Fixed

- Subagents: a child that works in a directory outside git no longer gives
  the warning "can't tell which files bash commands change in …". Before, each
  new directory gave it once, for example each new review folder. Outside git,
  a child's `bash` calls are still not checked for the edit lock, as before.
  After a `git init` there, the next call is checked. Other git failures (a
  broken `.git` file, no `git`, or a call over 10 seconds) still give one
  warning.

## 0.25.1 - 2026-10-15

### Added

- Status Plus: in fullscreen mode, a left click on the footer line of an
  extension status sends `status-plus:click` with `{ key }` on Pi's event bus.
  `key` is the key of that status. Other extensions can use it to do something
  when you click their line. The artifact extension is the first user. See
  "Status Plus" in the README for the contract.
- Status Plus: in a remote session (SSH or mosh), a click on a link in
  fullscreen mode copies the link and shows `Copied link: <url>`. Before, Pi
  tried to open the link on the remote machine. On a machine without a
  desktop, nothing occurred and no error showed.
  - The copy goes through the terminal (OSC 52). On the maintainer's Mac the
    link gets to the clipboard. On the maintainer's Windows PC it does not get
    there today. Then select the link in the notice.
  - When the copy fails, a warning shows the link.
  - A local session opens links as before.
  - Set `statusPlus.copyLinks` to `false` in `pi-extras.json` to turn it off.

## 0.25.0 - 2026-10-14

### Added

- Prompt templates `/deeper`, `/higher` and `/wider [task]`. Before work
  starts, the model plans a deeper version of the task (expert methods, raw
  material and an outside check), the outcome behind the task, or the other
  fields that can make it better. Then it shows a new prompt and waits for
  your approval. They come from Felix Rieseberg's "How to be more
  ambitious".
- Pull Link reads pages that refuse plain HTTP clients with a local headless
  browser. This occurs after HTTP 403, 429 or 503, a bot check (for example
  Cloudflare "Just a moment..."), a timeout or a dropped connection. On 15
  links that failed in real sessions, the tool now reads all 15.
  - The tool uses an installed Google Chrome or Chromium, or the Chromium of
    Playwright. It does not download a browser. When it finds none, the error
    gives the command `npx playwright install chromium`.
  - The result starts with "Read with a local browser" and gives the reason.
  - Each read uses a new temporary profile, and the tool removes it after the
    read. The browser does not load images. The tool stops the browser and
    all its processes after 30 seconds or when you cancel.
  - The browser sends each request through a proxy in the tool. The proxy
    resolves the name and refuses private and local addresses, also after a
    redirect.
  - Turn it off with `linkContext.browser: false`, or give the path of a
    browser.
- Subagents: the `subagent` tool description tells the model that a task
  that changes code needs `check`, and that read-only and research tasks
  need none. Before this change, 4 of 223 subagent calls on one machine set
  a check.
- Subagents: when a run ends normally, changes files and has no check, its
  report ends with `Not checked: this run changed files and had no check
  command. Verify the work before you rely on it.` A change is an `edit` or
  `write` call, or a `bash` command that the edit lock saw change files in a
  git work tree. After the update, `/reload` interrupts running subagents one
  time and then resumes them, because the subagents host version changed.

### Changed

- Pull Link: a 429 with a `Retry-After` of 10 seconds or less gets one retry.
- Pull Link: a 404 or 410 error says "page not found".
- pi-extras requires Pi 1.2.0 or newer, and it supports only the latest Pi.
  Update Pi before you update pi-extras.
- CI tests the latest Pi on each push and every day. A new Pi release now
  fails CI on the day it ships. `npm run test:pi -- <version>` runs the same
  test on your machine. Development uses Pi 1.2.0.

### Fixed

- Rate-limit recovery refuses to prepare a provider when Pi 1.2 rejects the
  whole `models.json` file. Before, it let the request go on.
- Pull Link: a dropped connection with one user agent no longer stops the
  other user agents. eBay item pages failed for this reason.
- Pull Link: when each `<article>` on a page is a teaser card, the reader
  reads `<main>`. Notebookcheck spec pages gave a few hundred characters.
- The test suite passes on Pi 1.2.0. Before, 47 tests failed on each Pi
  except 1.0.0, because the tests expected the package layout of Pi 1.0.0.

## 0.24.24 - 2026-10-14

### Added

- Pull Link auto-pull: links in a message that you type or send through RPC
  are read before the model starts. Pi adds them after your message as
  untrusted content, so the model needs no `pull_link` call. This saves one
  model turn for each message with links.
  - Limits for each message: 5 links, the first 12,000 characters of each
    link, and 4 images in total. Other links are named (5 at most) or only
    counted. The model can read more with `pull_link`.
  - Videos give the title, description, chapters and captions only. Pi does
    not run speech-to-text for them.
  - The model waits 15 seconds at most. A link that is not ready is named,
    and a later `pull_link` call uses the read that is still running.
  - Links in a message sent during a run reach the same request as that
    message. Messages from extensions and subagent tasks are not read.
    Links to local and private addresses are skipped.
  - The TUI shows one row, for example `Pulled 2 links: x.com/… · github.com/…`.
  - Turn it off with `linkContext.autoPull: false` in `pi-extras.json`, or
    with `/autopull off` for the current session.

## 0.24.23 - 2026-10-14

### Fixed

- Folded mode counts the artifact tools' calls in words of their own:
  `published 2 pages`, `asked 1 form`, `checked 1 page`, `searched artifacts
  1 time` and `read the inbox 1 time`. Before, a run with artifact calls
  folded to `called artifact_find`, or to `used 8 tools`. The old tool names
  count with the new ones.

## 0.24.22 - 2026-10-14

### Fixed

- Subagents find their transcripts after a session moves to another folder
  or machine. The child index keeps each transcript's whole path, so a
  session started on a Mac (`/Users/<name>/...`) failed to load on Linux
  with "Invalid child session path.", and the `subagent`, `message` and
  `stop_subagent` tools did not register. The index now finds each
  transcript in its own folder by the file name and warns one time. A path
  without a session file name is still refused.

## 0.24.21 - 2026-10-14

### Added

- Tool Display draws rows of its own for the artifact tools
  (`artifact_publish`, `artifact_ask`, `artifact_check`, `artifact_feedback`
  and `artifact_find`). The band says what the call does. The body gives the
  page's address (the inbox link for a private page), its expiry and its
  check in one line; problems fold into a hint, and ctrl+o shows each one.
  The old tool names keep the generic band, and an older artifact extension
  (a result with no details) gets a short text preview.
- Artifact feedback messages (`artifact-feedback`) are bands: `⇠ answer` and
  the page title, with the owner's fields in a gutter. Four lines show while
  collapsed, and a click or ctrl+o shows all of them. A deleted or expired
  page gets a `gone` band.

### Fixed

- A row that draws its result's images itself keeps Pi from drawing them
  under it. The artifact rows use this: before, each check image took a large
  block of the chat, or left blank space where the terminal cannot show
  images.

## 0.24.20 - 2026-10-14

### Changed

- The context percent is now the share of the point where Pi compacts the
  session, not of the model's whole window. That point is the window less
  `compaction.reserveTokens`, or less the reserve in
  `compaction.modelOverrides` for the selected model. Thus 100% means Pi
  compacts now. Before, a model with a 200k window and a 100k reserve
  compacted at 50%, and its figure never turned amber or red.
  - Status Plus footer: the figure shows `used / point` (for example
    `33k / 100k`). The bar and the colors (amber above 70%, red above 90%)
    follow the same point. The footer reads the settings files again only
    when one of them, the directory or the project trust changes.
  - Subagent rows, `/subagents` and the inspector: each child sends its
    compaction point with each reply. A child on a virtual model takes the
    window of the model that answered. Records saved before this version
    show the share of the window until their next reply.
  - With compaction off, or with a reserve as large as the window, the
    figures use the whole window, as before.
  - `HOST_VERSION` is now 6. At the first `/reload` to this version, a
    session's running children are interrupted and then resumed.

## 0.24.19 - 2026-10-14

### Changed

- Subagents: a run that reaches its time budget (`maxMinutes`) or cost
  budget (`maxCost`) now writes a report. Before, it was cut off at once,
  and its parent got only its last message.
  - The child's instructions name its budgets. At 80% of a budget, it gets
    one note that tells it how much is left. A time budget under 5 minutes
    gets no note.
  - At the limit, new tool calls are blocked and the child's own subagents
    stop. A tool call that already runs gets 60 seconds. Then the same
    session is asked for a report: what is done, what is not done, what it
    leaves behind, and the next steps. The prompt names the subagents that
    were stopped.
  - The run ends idle, and the child keeps its context. The report header
    says that it was written at the budget and that the work may be
    incomplete. The TUI row shows "reported at budget". No check runs.
  - A run can go over `maxCost` by a few replies at most.
  - If 2 replies after the wrap-up prompt still call tools, if the model
    fails, or if 4 minutes go by after the limit, the run is stopped as
    before.
  - The run log and `/subagents stats` count these runs as "at budget".
  - `HOST_VERSION` is now 5. At the first `/reload` to this version, a
    session's running children are interrupted and then resumed.

## 0.24.18 - 2026-10-13

### Fixed

- Pull Link: the network guard now stays on when you set `linkContext.proxy`
  or a proxy variable. Before, a proxy turned the guard off. The guard checks
  each request first, then sends it to your proxy with the checked IP
  address. It uses the proxy rules of yt-dlp, and it keeps the site's `Host`
  header in a tunnel. http, https, socks5(h) and socks4(a) proxies work, also
  with a user name and password. For any other proxy URL, the call stops
  before it sends a request.
- Bash Default Timeout: the model now gets the default timeout in the system
  prompt, for main and for subagent children. Before, Pi's own `bash` schema
  told it that the timeout has no default.
- Subagents: a child that was stopped before its first launch is no longer
  told that its last run may have changed files.
- Status Plus and Usage Guard: a rejected limit that comes with no percent
  now blocks its window and shows as an approximate 100%. Before, it was
  dropped. A successful response clears it, and it gives no pace, dollar
  figures or disagreement log line.

## 0.24.17 - 2026-10-13

### Fixed

- Pull Link: the media tools (yt-dlp, its helper and the token provider
  build) now get only the Node that runs Pi ahead of the user's PATH. Before,
  Pi put the whole folder of that Node first. For a system Node in
  `/usr/bin`, that also put `/usr/bin/git`, `python` and the other
  programs there ahead of the user's own. The first entry is now
  `node-bin/` in the media folder, with one link, `node`. On Windows, and
  when the link cannot be made, the old behavior stays.

## 0.24.16 - 2026-10-13

### Added

- Status Plus: when a proxy's approximate limit reading differs from the last
  usage-endpoint reading more than normal use explains, `status-plus.log` gets
  both readings. The gap must be 20 points or more. The line gives the
  percentages, reset times, ages and the proxy's status, so a wrong reading
  can be traced.

## 0.24.15 - 2026-10-12

### Fixed

- Docs: the Pull Link media tools install and update themselves, and
  `PI_OFFLINE` stops this. `docs/security.md` has a new Pull Link section
  with the requests, downloads, guard proxy, downloader limits and files.
- Docs: the speech model for video transcription downloads from Hugging
  Face on the first transcription. It is not pinned, it does not go through
  the guard proxy, and `PI_OFFLINE` does not stop it.
- Docs: the macOS microphone check needs Pi to run under a plain `node`
  binary.
- Docs: `docs/security.md` describes the Tokenfold and OpenRouter requests
  of the usage dollar figures, the session files they read, and the files
  in `usage-dollars/`.
- Docs: `usage` with `all: true` also polls, and `/usage` steers into a run
  that is working.
- Docs: the Cache Compaction providers include OpenAI chat completions.
- Docs: a subagent can't use `computer_use` or `windows_use`.
- Docs: the README lists every variable that the media tools get.
- Docs: the README lists every type of chain that runs unsplit, and gives
  the three timeouts of the test runner.
- Docs: the README and `docs/security.md` give the exact list of tools that
  a subagent child never gets.
- Docs: the pin example in the README uses a real tag.

## 0.24.14 - 2026-10-12

### Changed

- Subagents: `readOnly: true` keeps only tools that are known not to write
  files or run commands. It drops `powershell` and unknown extension and MCP
  tools, and it refuses a `tools` list that names another tool.
- Subagents: a project's `.pi/subagent-models.md` goes into the subagent
  tool description only when main trusts the project.
- Subagents: the worktree sandbox lets a child write only its own git data,
  its own branch and `node_modules/.cache`. The parent's hooks, config,
  `config.worktree`, other branches and `node_modules/.bin` stay read-only.
- Subagents: the report's apply command runs git only in the parent's
  checkout, on a snapshot that main wrote. A nested worktree's command uses
  its parent worktree's verified git folders.
- Subagents: the subagents of a worktree child may name a `cwd` only inside
  that child's worktree.
- Subagents: a `wait: true` subagent runs in its parent's slot. When it
  ends, the parent waits for a free slot before it continues.
- Subagents: `runs.jsonl` is private (mode 0600).
- Status Plus: header and poll limits use the same window keys, so a
  warning does not fire twice and a budget matches both. Codex windows are
  now `five_hour` and `seven_day`, and their reading history starts again.
- Status Plus: under a virtual model, usage warnings, header limits, rate
  limit recovery and cache compaction use the routed model. The footer
  shows "selection → routed".

### Fixed

- Subagents: a worktree child of main that works in a subdirectory uses the
  trust of the repository's top, not main's decision for the subdirectory.
- Subagents: a child's `edit` and `write` calls are checked again when they
  run. Paths with Unicode spaces and Windows paths are checked as Pi
  resolves them.
- Subagents: a child's `bash` and `powershell` calls with no timeout get
  `PI_BASH_DEFAULT_TIMEOUT`.
- Subagents: main's git commands in a child's worktree use the worktree's
  verified git folders. Fsmonitor, hooks, automatic gc and submodules are
  off, and git never follows a `.git` file that the child can write.
- Subagents: on Linux, main makes a worktree child's branch folders before
  bwrap binds them.
- Subagents: a subagent that was stopped and then resumed no longer runs
  twice, leaves a launch behind or loses the resume message.
- Subagents: a failed subagent stops its subagents before it ends. Their
  reports go to the nearest live agent above, or to main.
- Subagents: a message that resumes a subagent stays in its inbox when the
  launch fails, is stopped, or the session closes. Mail arrives oldest
  first.
- Subagents: agents no longer wait on each other forever. A question that
  would close a loop is refused, and an asker waits only on agents that can
  still answer.
- Subagents: `maxConcurrent` now holds for resumed sessions, woken parents
  and answered askers. Main can resume a grandchild, as the docs said.
- Subagents: `/subagents stats` no longer counts a run two times.
- Subagents: a worktree report no longer stages the worktree's files. A
  helper in its lead's worktree no longer tells the lead to delete it.
- Subagents: a `cwd` whose real path has a control character is refused.
- Subagents: when a child ends before its subagents, their reports give
  their own apply commands, so their later changes are not lost.
- Subagents: a fallback model gets its own thinking level. A Claude Code
  proxy turn-limit failure moves the run to a fallback model.
- Subagents: smaller fixes to restore, group hold, fork digest, widget
  depth, inspector feedback, and the `/subagents stop`, `resume` and
  `report` messages.
- Status Plus: a proxy quota answer without its usage-endpoint source no
  longer replaces readings less than 30 minutes old. Windows that the answer
  leaves out stay until their reset. They turn approximate when they are
  more than 30 minutes old.
- Status Plus: approximate readings show `~` before the percent in the
  footer (for example `7d ~96%`). The `usage` tool marks them
  `approximate`. They fire no warnings, have no dollar figures, and record
  no granted reset.
- Status Plus: a shared limit window that has no sample time comes from an
  older installed copy. It shows as approximate, and a partial proxy answer
  does not keep it.
- Status Plus: a Codex `limit_reached` blocks only the full window.
- Status Plus: Codex, OpenCode Go and OpenRouter polls obey Retry-After.
  Status Plus also keeps Retry-After when the shared poll file cannot be
  written.
- Usage: a notice lapses when its budget is cleared or changed, when the
  window falls below the threshold, or when the reset passes. The report
  marks a window that already reset.
- Status Plus: a subagent transcript over 50 MB is read in parts, not
  dropped.
- Usage: the spend ledger counts compaction, branch summary and cache-warm
  spend.
- Status Plus: a time more than 5 minutes ahead is clock skew. It no longer
  holds polls, snapshots or granted-reset readings.
- Status Plus: a limit header of `Infinity` gives no percentage.
- Fixes for the local day start at a DST change, local-engine detection
  (`0.0.0.0`, `::ffff:`, `.localdomain`), `PI_OFFLINE` for dollar fetches,
  and `~` in `PI_CODING_AGENT_DIR`.

## 0.24.13 - 2026-10-12

### Added

- Pull Link: yt-dlp, ffmpeg and the transcript client send each HTTP
  request, including redirects, manifests and fragments, through a small
  local proxy. The proxy refuses private, loopback, link-local, metadata and
  reserved addresses. When you set a proxy, your proxy decides instead.
- Shell Jobs: a job's completion says how many background processes were
  still running at exit and were stopped, when the count is known.

### Changed

- Shell Jobs: jobs run in Pi's shell (`shellPath`, else bash) with
  `shellCommandPrefix`, Pi's bin folder first in `PATH` and this session's
  `PI_` variables. Before, jobs ran in your login `$SHELL`.
- Voice: setup starts on its own only when Pi finds a microphone. On macOS,
  a background check lists the input devices and keeps the result for one
  day. Otherwise setup starts at your first dictation or with `/voice setup`.
- Pull Link: downloads stop at 2 GiB for video and 1 GiB for audio. Live
  streams, and videos of unknown length without a bounded `range`, are not
  downloaded. Media on other protocols, such as `ftp://` or `rtmp://`, is
  refused, and yt-dlp runs no external downloader except ffmpeg.
- Pull Link: `PI_OFFLINE` stops media installs, updates and release
  lookups. The token provider installs with `npm ci --ignore-scripts`.
- Rate Limit Recovery: a setting outside its range moves to the nearest
  limit, not to the default. `/rate-limit-recovery on|off` saves only
  `autoWait`.
- Bash Default Timeout: an explicit timeout passes through unchanged, and a
  default above 2147483.647 s is ignored. Pi's `powershell` tool also gets
  the default.
- Settings: a new `pi-extras.json` gets mode 0600.
- Windows Use: each VM's host key file is named by its Hyper-V id. An old
  file named by the VM name moves to the new name when only one VM maps to
  it.

### Fixed

- Settings: a `pi-extras.json` that does not parse is no longer replaced.
  Saves stop and name the file to fix, and a new session shows a warning.
- Settings: sessions that save at the same time no longer lose each other's
  changes. A save keeps a linked `pi-extras.json` as a link and keeps its
  mode.
- Settings: `/tool-display` and `/usage warnings` save only the setting that
  you change. pi-extras finds `pi-extras.json` where Pi finds its agent
  folder, also when `PI_CODING_AGENT_DIR` starts with `~`.
- Settings: a lock from a session that is still writing it is not taken,
  and a lock dated in the future no longer blocks saves.
- Usage: the dollar state files no longer lose updates when several
  sessions poll. A poll never waits more than 100 ms for another session's
  lock.
- Status Plus: the footer no longer ends Pi on a reset past the date range,
  an unknown time zone or a failed frame. Times then use the system zone or
  UTC.
- Status Plus: the footer measures CJK, emoji and links in terminal cells,
  so a line is never wider than the terminal.
- Status Plus: a small numeric `x-ratelimit-reset` is read as seconds from
  now. Header percentages stay between 0 and 100, and an epoch reset more
  than 400 days ahead is ignored.
- Voice: setup that goes on after `/reload`, `/new` or `/resume` no longer
  ends Pi. A daemon that cannot start stops the dictation with the cause.
- Voice: a dictation starts setup if the session did not, except offline.
  `/voice model` keeps a model that setup made ready while the menu was
  open.
- Computer Use and Windows Use: a client that cannot start, or whose output
  pipe fails, fails its calls instead of ending Pi. Close stops it.
- Windows Use: the Alt+F4 check reads the whole key set, also forms such
  as `F4+ALT` and `Alt}{F4`, and it also checks `win.call` with Shortcut.
- Windows Use: `win.start` starts only the VM with that exact name. Two VMs
  with the same name are refused until you rename one.
- Windows Use: a failed console drag or key release lets go of the mouse
  button and the keys, and reports every error.
- Windows Use: screenshots are decoded before a script gets them. An image
  that cannot be decoded becomes a note.
- Windows Use: waits no longer leak abort listeners, and a host that comes
  up after the session closed is stopped.
- Computer Use and Windows Use: the 5 s time slice no longer stops scripts
  whose calls run at the same time.
- `PI_OFFLINE=0` or `false` no longer counts as offline. As in Pi, only `1`,
  `true` or `yes` turns offline mode on.
- Editor border rows and the Status Plus timer log their errors instead of
  ending Pi.
- Shell Jobs: in chain steps, `set -e` no longer breaks `||` and `&&`
  recovery. An arithmetic error stops the same steps as before the rewrite.
  Commands with continued pipelines, `alias`, `eval` or a final
  backslash run as one step.
- Shell Jobs: logs keep output with no final new line and characters at a
  page boundary, and show no leftover color codes. Rows drop 8-bit C1
  controls.
- Shell Jobs: an untitled job starts normally and does not use up a job
  slot. A relative `cwd` is the session folder, and `~` is the home folder.
- Shell Jobs: jobs that `/reload` parks stop after a minute if shell-jobs
  does not load again. Widget and process errors are logged, not thrown to
  Pi. Settings that fail to load are read again at the next job start.
- Pull Link: the image type and size come from the image bytes. An image
  that Pi cannot decode is dropped, and images over 25 megapixels are never
  decoded.
- Pull Link: a broken media `state.json` is moved aside and logged. yt-dlp
  and the helper get no variable whose name looks like a secret, and the
  cookie copy is in a private temporary folder.
- Pull Link: cached results expire after 30 minutes, and an aborted call is
  never cached. Two pulls of one video at the same time no longer fail.
- Pull Link: GitHub links on branches with a slash work. Fences hold diffs
  that contain fences, and a cut gist file says that it is cut.
- Pull Link: a bad `og:image` or a null JSON-LD block no longer fails a
  pull. Titles decode HTML entities, and cuts never split an emoji.
- Pull Link: site-local IPv6 addresses, `.svc` names and the documentation
  ranges are refused.
- Tool Display: rows remove terminal sequences from foreign tool argument
  names, names and labels, and remove bidi and zero-width controls.
  Progress output that uses carriage returns shows its last state.
- Tool Display: `~` replaces the home folder only at a path boundary.
- Copy Blocks: cards keep their background after combined resets. Blocks
  come from Pi's Markdown lexer, so block numbers match the cards, and
  copies keep their tabs.

## 0.24.12 - 2026-10-12

### Added

- Subagents: a child that works through a `/reload`, or after a change to a
  file that its launch read, moves to a new session at its next turn
  boundary. The move keeps the same run, budget, check and report. A run
  moves for changed files one time; new code always moves it. The child does
  not move while it waits for an answer or for a `wait: true` subagent. Set
  `subagents.swapAtTurn` to `false` to turn this off. Each move writes a line
  to `~/.pi/agent/subagents/swaps.log`.
- Rate Limit Recovery: when the Claude Code proxy (Meridian) fails a turn
  with "Reached maximum number of turns", the extension sends the request
  again after 2, 5 and 10 seconds. It does this for main and for subagents,
  only when the failed turn ran no tool. Before, Pi did not retry this
  failure, and a subagent run stopped.

### Changed

- Subagents: the handover contract for `/reload` is now version 3. The
  first `/reload` after you update interrupts children and resumes them.
- Subagents: a run that changed no files since its last check skips the
  check, and its report says this. Fix rounds now count for the whole run.

### Fixed

- Subagents: a question that would wait forever on a held spawn is refused.
- Subagents: after a restart, a held spawn starts after the agents it waits
  for resume and end.
- Subagents: children's thinking settings and the inspector's look follow
  main's project-trust decision.
- Kagi Search: a cache test no longer fails on a slow machine.

## 0.24.11 - 2026-10-12

### Added

- Subagents: each report, note or question that reaches main ends with one
  line about the other agents that still work, for example
  `Still working: impl 37m $17.20, review queued after impl`. Main's
  `message` and `stop_subagent` results end with a short `Team now:` roster.
  Main does not need a turn to ask for this status.
- Subagents: `check` on `subagent` and `message`. After a run, the harness
  runs the command with the child's own bash rules and adds the exit code
  and the last lines of output to the report. `fixUntilPass` sends a failed
  check back to the child, at most that many times, before the parent hears
  of it. A check that fails, times out or can't run always wakes the parent.
- Subagents: `after` on `subagent`. The spawn waits in the queue, without a
  slot, until the named agents end. Then it starts with the path of each
  report. A report that only a waiting spawn needs does not wake the parent.
  Loops that would wait forever are refused.
- Subagents: the tool description and the child instructions tell agents
  to do review and fix loops directly, by message, and to report to the
  parent at the end.

### Changed

- Subagents: the handover contract for `/reload` is now version 2. The
  first `/reload` after you update interrupts children and resumes them.
  Later reloads keep them running.

## 0.24.10 - 2026-10-12

### Changed

- Subagents: `/reload` no longer stops children. A child that works
  continues on the code that it started with. Its next run uses the new code.
  A child that starts after the reload uses the new code. Mail to main waits
  during the reload and then arrives one time. When no child works, a team
  from the new code takes over. Some reloads must still interrupt children:
  a version that can't take over, a takeover that fails, or a reload that
  does not finish in 30 seconds. Then the next session start resumes them,
  as before, and sends the mail that waited. The first `/reload` after you
  update runs the old code, so it still interrupts children.
- Subagents: each child launch reads `settings.json`, the project's
  settings, `models.json`, context files, `SYSTEM.md` and skills again. A
  change to `compaction.reserveTokens` or to a model's `contextWindow` now
  applies to the next child that starts. Before the launch reads a changed
  `models.json`, Pi's own loader checks it. A file with an error does not
  change main's models.
- Subagents: a message to a child that finished less than two minutes ago
  uses its open session only when nothing that the launch read changed.
  Otherwise the child relaunches from its session file.
- Subagents: children read `APPEND_SYSTEM.md` before their own instructions,
  as main does. A project's file applies only when Pi trusts the project.

### Fixed

- Subagents: a child that works in main's directory now follows main's
  project-trust decision. Before, it trusted the project by default, so an
  untrusted repository's `.pi/settings.json` (for example
  `shellCommandPrefix`) and `.pi/SYSTEM.md` reached the child.

## 0.24.9 - 2026-10-12

### Fixed

- Usage dollars: a window that the provider resets before its reset time
  no longer reads too large. Before, the 7-day size counted the spend from
  before the granted reset. The tool now starts the window's spend at the
  granted reset. It uses Tokenfold's new `window_start` field, or a reset that
  it finds in its own readings (a fall of 10 points or more, or a fall to 0%,
  with the same reset time).
- Usage dollars: the tool now keeps a reading of each window at each limit
  poll, not only when an agent calls `usage`.
- Usage dollars: the window sizes that the tool saved before this release
  are not used. The first cycle after the update shows no size until 5% of
  the window is used.

## 0.24.8 - 2026-10-10

### Fixed

- Phase Spinner: while a folded line is live, the status line no longer
  keeps an empty slot where its spinner was. Its word starts right after the
  dash, and moves back when the spinner returns.

## 0.24.7 - 2026-10-10

### Changed

- Phase Spinner and Tool Display's folded mode: only one spinner moves at a
  time. While a folded line is live, it shows the spinner for what the model
  does now, and the status line above the editor shows an empty slot and a
  word that does not shimmer. Its words, clocks and colors stay. When no
  folded line is live (before the first one, or while the reply streams its
  words), the status line moves as before. Compaction, retry and branch
  summary statuses always move.

## 0.24.6 - 2026-10-10

### Changed

- Usage Guard, tool row: the band adds the dollars left for the active
  provider (`usage 7d 59%, $1,896 left`). The popup shows each limit's
  dollar figures under its row and names the provider when the report has
  more than one. It ends with the spend today and the dollars left per
  provider. `j` copies the JSON that the model received.

## 0.24.5 - 2026-10-10

### Fixed

- Usage Guard: `usage` with `all: true` now polls the providers of the
  session's scoped models that have no limit data yet. Before, a parent on
  Claude saw no OpenCode Go dollars, so it could not budget a Go subagent.
  The poll keeps the shared gap between polls.

## 0.24.4 - 2026-10-10

### Changed

- Tool Display, folded mode: a live line now shows the phase spinner's own
  spinner for what the model does now, 3 cells wide: the ping while it
  waits for the model, the helix while thinking text streams, the print head
  while it writes a call, the comet while a call runs, and the two comets
  while every running call waits on another agent. A line under a reply
  keeps its words in place; a line at the left edge moves its words 2
  columns in while it is live.
- Tool Display, folded mode: the words tell only what the model did. They
  no longer end with `thinking`, which also showed while the model had sent
  no thinking text yet, and no longer say `running` or `writing ... call`: a
  call counts in the past tense as soon as it shows. A run with no calls yet
  shows no line until thinking text comes, then says how long the model has
  thought (`Thought for 1.5s`).
- Subagents: an agent's spinner and words have every state main's phase
  spinner has. It waits for its model (the ping, `waiting for the model`)
  when a run starts and after its tools are done, instead of `thinking`.
  Thinking and writing start with their first text. A tool that runs shows
  the comet, a call being written the print head, a tool that only waits on
  another agent the two comets, and a retry the drain, in amber
  (`retrying, attempt 2 of 3`).

## 0.24.3 - 2026-10-10

### Added

- Usage Guard: the `usage` tool now gives dollar figures, so that an agent
  can budget work and subagents in money. Each limit gets a `dollars`
  object, and the report gets a `dollars` summary with the spend today
  (local time zone) and the dollars left per provider.
  - Claude and Codex windows: the window size is the spend in the window
    divided by the percent used. With the new `usageDollars.tokenfold`
    setting, Claude windows use Tokenfold's spend for all personal machines.
    Without it, they use the spend on this machine.
    Below 5% used, the last size seen for that window stands in, and the
    summary names any window that has no size yet.
  - OpenCode Go: the dollars left per model, from the published per-model
    caps for the `go` or `go-plus` plan (`usageDollars.opencodeGo`).
  - Monthly meters (Claude Enterprise, extra usage): business days left
    until the reset, a share per business day, the meter's growth today and
    what is left of today's share.
  - OpenRouter: the key's spend for the UTC day, the key limit that remains
    and the budget that blocks first.

## 0.24.2 - 2026-10-10

### Changed

- Tool Display, folded mode: the words of a live line are no longer
  brighter than the other lines. They keep the gray of a settled line, and a
  soft band of light crosses them from left to right, as on the phase
  spinner's word. With `/tool-display motion reduced`, the words do not move.

## 0.24.1 - 2026-10-10

### Added

- Tool Display: a call the model is writing now shows it. A pen moves in
  the bullet column while the arguments arrive, and the rail shows
  `writing`, the size so far and the time (`writing   1,204 chars   6.2s`).
  The newest 2 lines of the text being written show under the band, with a
  caret. Subagent and message rows show the same pen, rail and lines. When
  a provider holds the arguments until the end, the pen moves slowly and
  dimly and the rail shows only the time.
- Tool Display and Phase Spinner: new characters of a call's preview and of
  the live thinking tail show brighter for a moment, then fade. Reduced
  motion keeps them still.
- Phase Spinner: a compaction shows a live purple band at the bottom of the
  conversation, with why it runs, the size before and the time. With Cache
  Compaction, the band also counts the summary's tokens and shows its
  newest 2 lines as they stream. The final compaction band takes its place,
  and a cancelled compaction turns gray for 2 seconds.

### Changed

- Cache Compaction streams its summary request. The request is the same as
  before; the text deltas feed the live band.
- Tool Display, folded mode: a call that the model still writes reads
  `Writing subagent call`, not what it will do once it runs.
- Tool Display: an earlier call of a reply reads `queued` once the model has
  written it, although Pi completes a reply's calls only when the reply
  ends.

### Fixed

- Phase Spinner: a tool call whose arguments the provider holds no longer
  turns the status red after 10 seconds. It waits 2 minutes, as for a first
  token. Once arguments come, or the call ends, the 10-second rule applies.

## 0.24.0 - 2026-10-10

### Added

- Pull Link: a new `pull_link` tool. Give it a link, and it returns the
  content as markdown for the agent. It reads posts with their threads and
  replies from X, Bluesky, Threads, Mastodon, Reddit, Hacker News and
  LinkedIn, GitHub repositories, issues, pull requests, files, commits,
  releases and gists, and the readable text of any other page. A post's
  photos come back as images.
- Pull Link: video links (YouTube, TikTok, Instagram, Vimeo and the other
  yt-dlp sites) give the description, chapters, a transcript with time
  stamps, the thumbnail and top comments. The transcript comes from the
  captions, or from speech-to-text on this machine when there are no
  captions. Frames are on request, so a video does not fill the context:
  `at` gives the frames at exact times (from 2-second clips on a long
  video), and `frames` samples frames evenly, as images or as contact sheets
  of 12 with time stamps. `range` limits the transcript and the sampled
  frames to part of a video.
- Pull Link: image links in posts and comments (imgur, `i.redd.it`, direct
  image files) come back as images, and a direct image link returns the
  image.
- Pull Link: the first video link installs the media tools into the user
  cache, with no sudo and no browser, so the tool also works on headless
  Linux hosts. This includes the bgutil PO-token provider, which YouTube now
  needs for downloads and captions. The tools update every 3 days
  (`linkContext.refreshDays`).

## 0.23.9 - 2026-10-10

### Changed

- Tool Display, folded mode: a run of calls hangs under the reply that made
  them, set in two columns with no blank line between them. A reply's
  thinking alone reads `∴ Thought for 0.6s` directly above its words, as in
  the unfolded view, with no figures.
- Tool Display, folded mode: when all the edits (or all the writes) in a run
  are to one file, the line names that file (`edited footer.ts`). When one
  call fails, the line names it in red (`ls node_modules failed`); two or
  more are counted (`2 failed`).
- Tool Display, folded mode: an open run shows its rows inside a rule under
  a brighter line. The rule ends with `╰─ close`, and a click on it closes
  the run. An open `∴ Thought` line shows the full thinking text.
- Tool Display: a thinking label shorter than one second shows tenths
  (`∴ Thought for 0.4s`) instead of `0s`.

## 0.23.8 - 2026-10-09

### Added

- Cache Compaction: supports Pi's `openai-completions` API (OpenAI chat
  completions), which local engines such as llama.cpp, vLLM and other
  OpenAI-compatible servers use. Before, these sessions always fell back to
  Pi's own compaction with `unsupported-api`, which is a cold prefill on a
  local engine. The summary request keeps the system message, `tools`,
  `tool_choice`, `reasoning_effort`, the template arguments and every earlier
  message byte-identical, adds the instruction as a new user message, and
  sets only the output limit (`max_tokens` or `max_completion_tokens`). On a
  local OpenAI-compatible engine (Qwen3.8-Flash-Next), 18,311 of 19,229
  prompt tokens came from the cache. A cache marker that Pi moves to the last
  message does not count as a change.
- Cache Compaction: chat completions on a local engine (a loopback, private
  or Tailscale address, or a LAN-only host name) count as warm for 25
  minutes, not 4. `idleSeconds` still sets the limit per provider. Engines
  that unload an idle model on a timer, such as Ollama (`OLLAMA_KEEP_ALIVE`,
  5 minutes by default) and LM Studio (idle TTL), need a shorter
  `idleSeconds`.
- Cache Compaction: a thinking budget field in a chat-completions request
  (`thinking_token_budget` and similar) gets the same check as Anthropic
  and Google budgets. When the budget leaves no room for the summary, Pi's
  own compaction runs with `thinking-budget`.

## 0.23.7 - 2026-10-09

### Changed

- Phase Spinner: TPS in the editor divider is live. While the model streams,
  it counts the tokens that came in the latest second and changes on every
  frame, at least 12 times a second. A burst after a silence, such as a tool
  call that the provider held back, counts as if it came evenly over that
  silence, so it does not show as a false spike. When no tokens came in the
  latest second, between responses and when idle, TPS shows the prompt's
  average as before. The end line keeps the average:
  `π Worked for 41s, done 9:14 PM, avg TPS 98.1`.

## 0.23.6 - 2026-10-09

### Fixed

- Status Plus: the Anthropic monthly budget shows again when several Pi
  sessions use one account. Anthropic limits how often its usage endpoint
  answers one account, and each session polled it on its own clock, so most
  polls got HTTP 429 and the footer showed no dollars. The Pi sessions of one
  agent directory now poll once between them and share the result in
  `status-plus-limits/`, so a new session shows the last budget at once. A
  shared result older than 15 minutes gives only its budget, not its windows.
- Status Plus: when response headers update the 5h and 7d windows, the
  budget that the last poll found stays on screen until its month ends.
  Before, it went away 15 minutes after the last good poll.
- Status Plus: a refused limit poll now writes a line such as
  `anthropic limit poll failed: HTTP 429` to `status-plus.log`, and polling
  waits as long as the provider's `Retry-After` asks, for at most an hour.

## 0.23.5 - 2026-10-09

### Fixed

- Status Plus: the session cost no longer goes up and down by itself when
  the subagents of a session have more than 64 MB of transcripts. Before,
  each walk of the transcript could read only 64 MB of child sessions that
  were not in its cache, so two walks in a row counted different children.
  On a session with 83 MB of child sessions, the total changed by dollars
  every 30 seconds. The footer now keeps only the parts of each child
  session that it counts (1 to 12% of the file), reads a growing session
  from where it stopped, and keeps a child's earlier records when a walk
  cannot read it yet.
- Status Plus: when one walk cannot read all the child sessions, as after a
  resume of a very large session, the footer reads the rest 250 ms later,
  not on the next 30 s walk. It does not show that catch-up as a new charge.

## 0.23.4 - 2026-10-08

### Changed

- Status Plus: when a provider row does not fit, it drops the reset times
  first and keeps the token counts. A window above 70% still shows its
  countdown inline. Before, the token counts went first.
- Status Plus: a model-family window at 0%, such as `7d-fable` while that
  family goes unused, is not shown, and neither is its reset time. It shows
  again at 1% or more, or when it blocks.

## 0.23.3 - 2026-10-08

### Changed

- The shared color for local and other custom providers is now a soft mint,
  not olive, in the footer and the subagent views.

## 0.23.2 - 2026-10-08

### Changed

- Every provider that pi-extras has no color for, such as a local or
  self-hosted server, now shares one muted olive. The footer uses it for the
  provider's row and for the model name, and the subagent views use it for
  the agent's `◆` and name. Before, the footer drew these providers in dim
  gray and the subagent views in Pi's custom-message purple. An agent whose
  model names no provider is still purple.

### Fixed

- Status Plus: a free provider's row shows only after it sent or made
  tokens. A request that failed before its first token no longer adds a
  `0 in · 0 out` row.

## 0.23.1 - 2026-10-08

### Fixed

- Status Plus: the tool count counts each step of a chained command in a
  subagent, and each call a codemode script made. Before, it counted only
  the chains Tool Display saved, and Tool Display saves none in a subagent
  or inside a script, so the count fell further behind as a session used
  more subagents. It now counts as the folded lines do. A saved chain still
  counts the steps it ran; any other chain counts the steps in its command
  text. On a long session with subagents, the count went from 3,686 to 3,870.
- Status Plus: a chained command counts its steps while it runs, not only
  after it ends.

## 0.23.0 - 2026-10-08

### Changed

- Status Plus: the tool count counts each step of a chained command by
  default, and it is as dim as the other counters in both modes. A click or
  `/tool-display count calls` still counts one per call, and a saved choice
  stays.
- Status Plus: limit windows keep one order: the shortest window first, each
  window before its model-family window (`5h · 7d · 7d-fable`), then rate
  limits, budgets and credits. The resets follow the same order. Before,
  they took the order of their source, and Meridian lists the window it saw
  last first.
- Status Plus: the footer walks the transcript only when the branch gains an
  entry, and on its 30 s timer. A request's start, its limit headers and a
  limit poll only repaint. A walk no longer hashes each message again: on a
  4,000-entry session with subagents it takes 5 ms, not 47 ms.

### Added

- Status Plus: a provider whose models all cost nothing in Pi's model list,
  such as a local or self-hosted server, gets its own row after the paid
  ones once it has done work: `$0.00`, its airtime and its tokens. A row with
  no limits ends after its tokens, and a provider id longer than 15
  characters is cut.

### Fixed

- Status Plus: a reply's cost shows when Pi saves the reply. Before, it
  showed only after the reply's tools ran or at the next 30 s tick, because
  Pi tells extensions about a reply before it saves it.

## 0.22.8 - 2026-10-07

### Added

- Subagents: each agent's row shows its context as `48k 24%`: the size after
  its last reply and that size's share of the model's window. The percent
  turns amber above 70 and red above 90, as the footer does for main. After
  a compaction the size is `?` until the next reply, and a finished agent
  keeps its last size. The widget, the agents view, the inspector's title
  bar, the row of a child main waits on and the plain `/subagents` list all
  show it.

### Changed

- Subagents: the inspector's top rule no longer shows `ctx N%`, because its
  title bar shows the context.
- Subagents: a restore drops a saved context size that is not a positive
  number, and keeps the child.

## 0.22.7 - 2026-10-06

### Added

- Subagents: a `cwd` option on `subagent`, as an absolute path or one that
  starts with `~/`. The child starts in that directory: its tools,
  `AGENTS.md` and relative paths work from there. Its own subagents start
  there too, and a resume or a restore keeps it. A path that does not exist,
  is not a directory or has control characters is refused with what is
  wrong.
- Subagents: that directory's project settings and resources load only as
  Pi would load them without a prompt: nothing there needs trust, you
  trusted it, or `defaultProjectTrust` is `"always"`.
- Subagents: `isolation: "worktree"` makes the worktree from the repository
  at `cwd`, and the child starts in the same directory of the worktree. So a
  parent whose directory is not a repository, such as `~`, can start
  worktree children. A read-only child's subagents can't do this, because it
  runs that repository's git hooks.

### Changed

- Subagents: for files outside git, the edit lock belongs to the child's
  checkout: git's top level of its `cwd`, or that directory. Before, one lock
  covered these files for all children. Children without `cwd` still share
  the parent's. Links are resolved, so two paths to one directory are one
  checkout.
- Subagents: a refused edit names the holder and the checkout or worktree
  path, and so does the note on a `bash` command that changed files there.
- Subagents: two agents' `bash` commands that run at the same time in one git
  work tree, from different directories of it, count as one place, so
  neither one's changes are blamed on the other.
- Subagents: the inspector draws a child's tool rows against its own
  directory (its `cwd` or worktree), not the parent's.
- Subagents: the `subagent` description and schema explain `cwd` and
  `isolation`, with one example.

## 0.22.6 - 2026-10-06

### Changed

- Tool Display, folded mode: the folded lines use the darker grays of 0.22.1
  again. The words are `muted`, and the bullet and figures are `dim`.
- Phase Spinner: the end line no longer shows the prompt's tools, tokens and
  cost in folded mode. It is the same in both views:
  `π Worked for 2m04s, done 4:13 PM`. A prompt of one minute or more now reads
  in minutes, in place of only seconds (`124s`).

### Removed

- The end line no longer saves totals in its custom entry. Totals that 0.22
  saved are ignored.

## 0.22.5 - 2026-10-06

### Changed

- Tool Display, folded mode: tools without a kind of their own, such as MCP
  tools, are counted together (`used 44 tools`, or `used 2 other tools` after
  the known kinds). Only one such tool with a short name is named. When the
  words do not fit the width, the line shows the total count:
  `● Used 45 tools, ↑681k ↓6.9k 2m21s`.
- Tool Display, folded mode: the figures follow one comma, with spaces between
  them, and without the word "tokens". The end line drops "tokens" too:
  `π Worked for 11s, 5 tools, ↑1.2M ↓1.6k, $0.30, done 1:26 PM`.

## 0.22.4 - 2026-10-06

### Changed

- Tool Display, folded mode: a folded line starts with the same `●` as the
  other rows (a spinner while it is live), and its parts are joined by
  commas: `● Ran 4 commands, read 1 file, ↑875k ↓1.4k tokens, 8.8s`.
- Tool Display, folded mode: lines show the tokens sent (`↑`, cache included)
  and received (`↓`). The cost moves to the end line of the prompt only, which
  also shows `↑` and `↓`.
- Tool Display, folded mode: each step of a chained command counts as a
  command, and the calls in a codemode script count in its place.
- Tool Display, folded mode: a cut line ends in `…` without a comma before it.

## 0.22.3 - 2026-10-06

### Changed

- Tool Display, folded mode: a folded line is one block on the left. The
  figures follow the words after a `·`, as the end line reads, instead of
  sitting at the right edge. The number of calls is left out, because the
  words count them already.
- Tool Display, folded mode: a line of thinking alone says how long, for
  example `▸ Thought for 2.5s · 180 tokens · $0.07`.
- Tool Display, folded mode: the end line of a prompt uses the folded lines'
  lighter gray.

## 0.22.2 - 2026-10-06

### Changed

- Tool Display, folded mode: a reply that thinks and then writes keeps its
  thinking in a folded line, so the live `Thinking…` line no longer goes
  away when the words start. Without calls before it, the reply gets a
  `▸ Thought` line of its own, with its tokens, cost and thinking time.
- Tool Display, folded mode: folded lines use brighter grays.
- Tool Display, folded mode: a line's time also counts thinking after the
  last call, and a run of calls starts its time where the reply that made
  them stopped thinking.

## 0.22.1 - 2026-10-06

### Added

- Tool Display: folded mode, off by default. `/tool-display folded on` hides
  tool rows and thinking. Each run of work between two replies becomes one
  line, for example `▸ Ran 3 commands, read 1 file, edited 1 file`, with the
  number of calls, output tokens, cost and time at the right. While the model
  works, the line is live and its figures count up. Click a line to open its
  run; ctrl+o opens every run. The end line of a prompt adds the prompt's
  tools, tokens and cost. The setting is `toolDisplay.folded`. The `fold` key
  of the folding that 0.18.0 removed does not turn it on.

## 0.22.0 - 2026-10-05

### Added

- Subagents: model fallback. When a child's model can't serve its run
  (quota or usage limit, a rate limit, an overloaded provider, missing
  credentials, a model that is gone), the run goes on from the child's
  session on the next model of `fallbackModels`. The default is the default
  subagent model, and `[]` turns fallback off. The report says which model
  failed and which one ran, because the fallback can cost more.
- Subagents: a `tools` list on the `subagent` call gives a child only the
  tools it names. A child's own subagents never get more tools than it has.
- Subagents: a worktree child's `bash` commands run in an OS sandbox
  (`sandbox-exec` on macOS, `bwrap` on Linux when it is installed), so they
  can't write into your checkout or install into the linked `node_modules`.
  The worktree's git data and tool caches stay writable.

### Changed

- Subagents: a child's `bash` call that changes files in a checkout now
  takes its edit lock, as `edit` and `write` do. When another child holds
  the lock, the call's result says what it changed. This is found after the
  command ran; it can't be prevented.
- Subagents: the edit lock belongs to the git checkout or worktree of the
  edited file, not to the folder the child started in, so children that edit
  in different repositories or worktrees no longer block each other.
- Subagents: mail for a child that is not running, answers it is owed, and
  messages it has not read yet survive a restart or a crash. Before, unread
  messages were lost even when a run only failed or was stopped.
- Subagents: the subagents of a read-only child are read-only too.

### Fixed

- Subagents: `isolation: "worktree"` failed in a repository that has a
  `node_modules` folder and lists it in `.gitignore` (since 0.20.0).

## 0.21.0 - 2026-10-05

### Added

- Subagents: run budgets. Each run of a child stops after `maxRunMinutes`
  (default 60) and, when you set it, `maxRunCost` (US dollars). The
  `subagent` call can set `maxMinutes` and `maxCost` for one child. Time
  pauses while the child waits for an answer. A child stopped over its
  budget tells its parent so in its report, and a message resumes it with a
  fresh budget. A hung child no longer keeps `pi -p` open.

### Changed

- Subagents: the one-writer rule now starts at the first edit, not at the
  start of a child. The first child that calls `edit` or `write` in the
  shared checkout, or in one worktree, holds it until its run ends. An edit
  there by another child is refused with what to do instead. The holder's
  own subagents and parents can edit beside it. Children no longer need
  `readOnly: true` to run in parallel. `bash` is not covered.
- Subagents: a worktree child's `edit` and `write` calls must stay inside its
  worktree.
- Subagents: when a peer's message starts a new run of a finished child,
  the report of that run reaches the parent without waking it. Main reads it
  at its next turn.

## 0.20.0 - 2026-10-04

### Added

- Subagents: a `stop_subagent` tool. Main can stop a subagent and
  everything it started, and a child that may start subagents can stop its
  own. The call returns how the child ended and its last message, so no
  report follows. A message resumes it later with its context.
- Subagents: `isolation: "worktree"` gives a child its own git worktree at
  `<repo>.worktrees/<name>` on branch `subagent/<name>`. It starts from the
  parent's current files, uncommitted changes included, and links
  `node_modules`. The parent's files and index stay unchanged. The report
  counts the changed files and gives the commands to apply the changes and
  then remove the worktree. Worktrees stay until you remove them.
- Subagents: a failed or stopped child resumes when main, its parent or you
  write to it, and it is told first how its last run ended.

### Changed

- Subagents: only one writer at a time works in the shared checkout. A child
  is a writer unless `readOnly` is true. A second writer is refused with its
  options: `readOnly`, `isolation: "worktree"`, or wait for the first one's
  report. A writer's own helpers can share its checkout.
- Subagents: a child waits only on questions to main or its parent. A
  question to a peer or to its own subagent returns at once. The answer
  arrives as a message that wakes the asker, and its report waits until
  every agent it asked answers or ends, so agents can no longer wait on each
  other in a loop.
- Subagents: a child's session leaves memory when the child ends: at once
  when it failed or was stopped, after two quiet minutes when it finished.
  A message reloads it from its session file.
- Subagents: the inspector shows a child as a normal Pi chat on a tinted
  background, with live replies and clickable tool rows.
- Subagent rows show the name, time, cost and model before what the child is
  doing. The context percentage left the row.
- Rate limit recovery: `maxRecoveries` is 10 per run by default (was 3).

### Fixed

- Subagents: `pi -p` and `--mode json` no longer exit before background
  children report. Main waits for them, reads their reports, questions and
  notes, and answers a child's question so that the child can continue.
- Full-screen sheets, such as the subagent inspector, keep their background
  color after styled text that ends with a combined reset code such as
  `ESC[0;3m`.

## 0.19.3 - 2026-10-02

### Fixed

- Copy Blocks: code blocks and quotes in replies are cards with a `copy`
  label again. Since Tool Display began to draw replies in a shared bullet
  gutter (0.16.0), the gutter hid each reply from Copy Blocks, so replies
  showed plain fences and no labels. Only `/copy-block` still worked. Copy
  Blocks now finds the reply inside the gutter, and the reply keeps its
  bullet in either load order.

## 0.19.2 - 2026-10-02

### Fixed

- Subagent mail to main is no longer lost or raced around Esc and
  compaction. A note, question or report that arrived while main worked was
  steered into Pi's queue, which Esc clears, so pressing Esc dropped it, and
  `/compact` mid-run left it stuck there until something else woke main. It
  now lands at main's next turn boundary, main takes one more turn before it
  stops if it hasn't replied since, and Esc leaves it in the transcript.
  After a `/compact` that stopped main's turn, a hidden reminder naming who
  wrote wakes main to reply. Mail that arrived during a manual `/compact`
  started a turn on the uncompacted context while the summary was being
  written; it now waits and wakes main once the compaction is done, after
  any prompt you typed during it.

## 0.19.1 - 2026-10-02

### Added

- A view of every subagent at once. The widget's `(view)` or `/subagents`
  opens it over the full terminal: each agent's live row with its task under
  it, children under their parents, and a count of what they are doing and
  what they have cost on top. Use ↑↓ and Enter, or click, to open an agent's
  inspector; Esc there comes back to the list. It replaces the plain-text
  picker `/subagents` used to open.

### Changed

- The subagents widget shows up to four agents. A fifth turns the last row
  into `+2 more subagents · 2 working  (view)  (expand)` instead of a
  `+N more` line that did nothing when clicked, and it never says `+1 more`.
  The rows kept are the agents that need you first (asking, failed,
  interrupted), then those still working; finished ones give way first.
  `(expand)` shows as many rows as fit, up to all of them, while the
  transcript keeps at least half of the room the editor and footer leave;
  `(collapse)` takes them back.
- `/subagents <name>` with a name that isn't an agent says so instead of
  opening the list.

## 0.19.0 - 2026-10-02

### Changed

- Shell jobs and subagents no longer look alike. Before, both started as the
  same `↳ name  in background` chip, ran as the same gray band above the
  editor and finished as the same green band.
  - A running shell job's band now fills with its real progress. A command
    that starts with `sleep N` fills over those N seconds. A meter in the
    job's newest output line (curl, wget, rsync with `--info=progress2`, git
    with `--progress`, tqdm, ninja, pip or cargo when they draw one, or a
    percentage drawn beside a bar) fills it with what the meter says: the
    percentage, then time left (written the same for every tool), size and
    speed. A bare percentage counts only while it climbs, and a finished
    meter stops filling, since the job may still be working. Jobs with no
    known progress sweep and show their latest output line. The start row is a still gray band,
    `Title  $ command  ⇢ background`, that takes `✓ exit 0 · 29.9s`,
    `✗ exit 2` or `■ stopped` when the job ends, and the completion shows the
    last output lines in a gutter under its band. A job's details sit side by
    side, its title first, instead of across the line.
  - Subagents read like someone in a conversation, with no band behind them:
    a `◆` and name in the provider color the footer uses for its model
    (purple for a provider without one), then what the agent is doing and
    its facts close beside them. A start reads `◆ name joined  model  working`
    with the task under it, a report `◆ name reported  1m12s  model`, and mail
    `◆ name → main  asks`. The row above the editor shows its run time, what
    it is doing (with the same animation main's spinner uses for that work:
    thinking and writing in the agent's color, a tool call in the tool color, compacting, or how it
    ended), then its model, cost and context. Names and times line up, so
    what each agent is doing starts in one column. A child main waits on
    shows the same row in its `subagent` call.
  - Both inspectors keep the sheet's own background; only the title takes the
    tool color or the agent's color. A subagent's inspector shows the
    messages it received as those same rows (`→ name  you wrote`,
    `→ name  main asks`, `◆ sender → name  note`, `◆ child reported`)
    instead of the `Message from main:` and `Question from main, who is
    waiting for your reply` text its model reads.
- Times read the same on every row: `8.6s`, then `24m23s` and `1h50m`. Tool,
  job and subagent rows break into hours instead of reading `62m 05s`, and a
  bash call's timeout is in the same units as the time beside it, so
  `20m 02s / 1800s` is now `20m02s / 30m00s`. Job completions, Kagi and
  Computer Use rows use the same shape.
- While the model writes a `write` call, the phase line, the terminal tab and
  a subagent's row say `Writing main.md` instead of `Writing write call`, and
  an `edit` reads `Editing cc-phase.ts`; the file shows once its path has
  streamed in. Other calls still read `Writing bash call`, and a subagent's
  row now says that too instead of `calling a tool`.

### Added

- Usage Guard reports pace. When a window's length and exact reset time are
  known, the `usage` tool, its popup and its warnings say whether use is
  `on pace` (heading for 90% to 110% at reset), `above pace` or
  `below pace`, from the average rate since the window began. An above-pace
  limit also gives when it is expected to reach 100%. Under 5% into a window,
  or under 1% used, it says `too early to tell`. Pace doesn't change warning
  thresholds.

### Fixed

- A proxy quota rejection no longer keeps blocking after the quota resets. A
  later reset cycle, or a successful response from the model it applies to,
  clears it below 95% used; a newer quota error brings it back. Cleared
  warnings stay in history but no longer reach later requests, and a reload
  after an update keeps the stored limits and flags.
- `/tool-display motion reduced` now also holds the shell job and subagent
  spinners still, including those in their inspectors.
- A subagent's inspector no longer says `report queued` after the report has
  reached main.
- Colored job output no longer leaves codes like `[32m` in the line above the
  editor or in the completion's output lines.

## 0.18.3 - 2026-10-01

### Fixed

- Cache Compaction works in sessions where another extension, such as
  remote-pi, leaves its own notices out of requests. Pi then merges the
  session's system messages into one, and Cache Compaction didn't recognize
  that request, so it used Pi's compaction instead. It now applies the same
  merge itself and accepts it only when the result matches exactly.

## 0.18.2 - 2026-10-01

### Fixed

- Cache Compaction now runs in real sessions. Before, it skipped every
  session that starts with a startup notice, which is most of them, and
  subagents never loaded it. An expired Usage Guard warning no longer blocks
  it either. It still checks the real request before sending anything.
- The subagent panel showed `1ms` for runs restored from before 0.15.0. It now
  shows how long they ran.

### Added

- Cache Compaction logs each decision to `cache-compaction.log` in the agent
  directory: which path ran, why, the token estimates and the cache usage.
  It never logs message content.

## 0.18.1 - 2026-10-01

### Changed

- Phase Spinner: a stopwatch beside the status word shows how long the current
  step has run, such as `Thinking… 00:12.4`, so long thinking or a stalled
  request is easy to see. `Time` on the right still shows the whole prompt.
  `1 token` is now singular.
- Tab Status turns on progress by itself in Windows Terminal, including WSL
  tabs. Windows Terminal doesn't report its version, but every release since
  1.6 draws the ring and older ones ignore it. A failed turn fills the ring red,
  and a full yellow ring means Pi is waiting on you. `tabStatus.progress: false`
  turns it off.

## 0.18.0 - 2026-10-01

### Changed

- Phase Spinner's live status moved into the editor's top divider, for example
  `⢌⡱⢎ Thinking… ↓ 212 tokens ─── TPS 109.3 ─ TTFT 0.7s ─ Time 00:15.8`.
  There is one clock, and narrow terminals drop TPS, then TTFT, then tokens.
  The line under the conversation is gone; live thinking and queued messages
  stay there.
- The status names the phase in plain words: `Thinking…`, `Writing bash
  call…`, `Running bash…`, `Writing reply…`. The pie and π verbs are opt-in
  with `phaseSpinner.verbs: "playful"` or your own list.
- A finished prompt ends with `π Worked for 41s, done 9:14 PM`.

### Removed

- Tool-call folding, with `/tool-display fold` and the `fold` setting. Every
  tool row stays visible; ctrl+o still expands them all. A leftover `fold` key
  is ignored. Restart Pi after this update: `/reload` leaves the old folding
  code loaded, though it does nothing.

## 0.17.0 - 2026-10-01

### Added

- Tab Status shows Pi's state in the terminal tab. iTerm2 3.7.0+ gets a colored
  status dot with a short detail. iTerm2, Ghostty, WezTerm and Windows Terminal
  get tab progress that pauses for dialogs and Rate-limit Recovery waits and
  turns red after a failed turn. Background Subagents and Shell Jobs count as
  working. Progress turns on by itself only in terminal versions known to
  support it. Idle details say `Done`; `tabStatus.detail: "reply"` shows the
  start of the last reply instead. Settings live under `tabStatus` in
  `pi-extras.json`.

## 0.16.0 - 2026-10-01

### Changed

- Phase Spinner is redesigned: the line under the conversation reads like
  `⢌⡱⢎ Proofing… (12s, ↓ 212 tokens, thinking)`. The verb comes from a list
  of pie and π words and lasts the whole prompt; `phaseSpinner.verbs` sets your
  own. Each kind of work has its own spinner: a ping while the request goes
  out, a helix while the model thinks, a print head while it writes a tool
  call, an orbit while tools run, and a wave that follows the token rate while
  the reply streams. While the model thinks, its newest three lines show under
  the spinner. When a prompt finishes, a dotted π waves in and out and the
  transcript keeps `π Proofed for 41s, done 9:14 PM`, or `π Stopped after 12s`.
  These lines are only drawn; the model never sees them.
- Tool Display: finished calls fold into one line such as
  `● Read 2 files, ran 1 shell command`. Click it to open that run; ctrl+o
  opens every row; `/tool-display fold off` turns folding off. Running and
  failed calls never fold. Tool rows share the bullet column with the agent's
  text, a running call's bullet says what kind of call it is, and details are
  separated by commas instead of `·`. Finished thinking rests as one
  `∴ Thought for Ns` row.

## 0.15.1 - 2026-10-01

### Fixed

- Failure-log lines (for example `rate-limit-recovery.log`) are written before
  the call returns, so a line logged during shutdown is no longer lost. This
  also ends an intermittent test failure on CI.

## 0.15.0 - 2026-10-01

### Added

- Subagents survive `/reload`, restarts and crashes. A saved index brings back
  each child's name, task, settings and run count, so `message` reaches
  finished children again. Children that a `/reload` interrupted resume on
  their own, once; after a restart or crash they come back paused and main
  gets one notice. `/subagents resume <name>` continues a paused child, and
  `/subagents` lists orphaned child sessions. Change the policy with
  `subagents.resumePolicy` (`"reload"`, `"always"` or `"notify"`).

## 0.14.1 - 2026-09-30

### Fixed

- Subagents: reports longer than 12,000 characters are no longer cut short.
  Each finished run saves its full report to a private Markdown file beside
  the child session, and the completion message gives that path next to the
  preview. `/subagents report <name>` shows the latest one. Failed and stopped
  runs save any final text too. If saving fails, the message still arrives
  and points to the session file as before.

## 0.14.0 - 2026-09-30

### Added

- Cache Compaction (on by default): compaction summaries reuse the session's
  prompt cache. The summary request is the session's next turn with a
  summarization instruction added, instead of Pi's separate summarization
  prompt, which pays for the whole context again. In local tests a summary
  cost a third as much at 15k tokens of context and a sixteenth or less at
  42k. Automatic compaction needs room in the context window for the summary:
  at Pi's default `compaction.reserveTokens` (16,384), later compactions in
  long sessions often don't have it and use Pi's compaction as before, and a
  reserve of 32,768 gives them room. Anything uncertain falls back to Pi's
  compaction. Turn it off with `cacheCompaction.enabled: false` in
  `pi-extras.json`.

## 0.13.0 - 2026-09-30

### Changed

- pi-extras requires Pi 0.99.2 and from now on follows Pi's latest release.
  Older Pi versions are no longer tested; update Pi along with pi-extras.
- Phase Spinner shows what the agent is doing on a line of its own right
  under the conversation, instead of at the left of the editor border.
  Messages queued for the agent show below that line, and the border keeps
  tokens per second, time to first token and the run's time. Phases read as
  a sentence: Preparing, Sending request, Waiting for first token, Thinking,
  Writing, Calling `<tool>`, Running `<tools>`. The line relies on Pi's
  interactive layout; if a Pi update changes it, the phase goes back to the
  border.
- Transcript rows (tool calls, background jobs, subagents, agent mail and
  compaction) keep two columns at their left, and their content moves two
  columns right. A spinner turns there while the model writes the call or it
  runs, in step with the main spinner; a still dot marks a call waiting its
  turn.
- Copy Blocks: code blocks and quotes ten rows or taller have a `copy` label
  at their foot too, so one is in view from either end.

### Fixed

- Rows in the transcript no longer draw wider than a very narrow terminal,
  which made Pi stop drawing.

## 0.12.7 - 2026-09-30

### Fixed

- Cross-agent communication uses a shared purple band: mesh `agent_send` and
  `agent_request`, subagent `message` calls and incoming mail. Questions and
  delivery failures keep amber or red rail words; reports keep outcome colors.
- Incoming remote-pi mesh messages render as expandable Markdown with a readable
  sender and reply rail, instead of a raw custom-message block. Transport
  instructions stay in model context but are hidden from the human view.
- Numbered bash steps and codemode calls keep one cell width past nine, so the
  chips, commands and step output stay aligned (for example 9 and 10).
- Subagent and mesh mail bodies no longer reach the Markdown parser when they
  are very large or deeply nested: 2,000 nested list items could exhaust the
  heap and end the Pi process. Such bodies show as bounded plain text. Bodies
  are laid out once and reused across redraws instead of re-parsed each frame.

## 0.12.6 - 2026-09-30

### Fixed

- Usage Guard warnings stop reaching the model once their window resets. A
  delivered notice such as "5h is at 98%, sleep until the reset" previously
  stayed in every later request for the same provider, even hours after the
  reset. It remains in raw history but is omitted from the model's context.

## 0.12.5 - 2026-09-30

### Fixed

- Usage Guard no longer queues idle warnings that can reach a different model
  after a switch. Each request checks the active provider and model family,
  including background-job wakeups and queued follow-ups. Obsolete automatic
  notices remain in raw history but are omitted from unrelated models' context.
  Undelivered idle warnings do not count as fired; unknown models fail closed.
- Codemode no longer reports incomplete call history merely because a large
  nested-output preview was truncated. Genuinely missing calls or incomplete
  saved records still show the warning, including during live execution.

### Changed

- Codemode displays a bounded preview of the newest JavaScript lines while
  arguments stream, including collapsed rows. Before source arrives it shows
  “Writing JavaScript…”. Draft source never implies calls are queued or running.

## 0.12.4 - 2026-09-30

### Added

- Rate-limit Recovery: short rate limits, such as OpenRouter's "temporarily
  rate-limited upstream" and other 429s without a structured reset, are waited
  out instead of failing after Pi's roughly 14-second retry. Waits back off 5,
  10, 20, 40, then 60 seconds (jittered, never below the 429's `Retry-After`)
  for up to `transientMaxWaitSeconds` (default 180, `0` leaves them to Pi) per
  streak, in every session including subagents. Interactive sessions show a
  countdown; Esc cancels, and switching models resumes at once with the new
  model. Quota, billing and usage-limit errors keep their existing handling.

## 0.12.3 - 2026-09-30

### Fixed

- Starting a subagent ran every installed extension's setup for the child.
  remote-pi then delivered the parent session's agent-network messages to the
  newest child, and after one such delivery held later messages until the
  parent's next turn ended, sometimes for hours. A child now loads only the
  extensions that provide its tools, with the same tools as before.
- A subagent's note to an idle main session sat unread until something else
  woke main, usually the child's report minutes later. Notes now wake main
  like questions and answers do. What the user types to a child directly is
  still recorded without waking main.

## 0.12.2 - 2026-09-30

### Fixed

- Rate-limit Recovery: an Anthropic subscription request that returns headers
  and then only keep-alive pings (seen near :00 and :30 UTC) no longer hangs
  the turn for minutes. After `anthropicFirstEventSeconds` (default 45, `0`
  disables) without a real event, it fails as a timeout and Pi's own
  auto-retry sends it again. Only bearer-auth requests direct to
  `api.anthropic.com` are watched; API keys, proxies and other providers are
  unchanged.

## 0.12.1 - 2026-09-30

### Fixed

- A resumed child could answer main's question in the same response as other
  tool calls (when tools run one at a time, or when the answer comes from
  inside another tool) and then report without waking main. The answer now
  counts as the whole report only when its response made just that `message`
  call; otherwise the report wakes main.

## 0.12.0 - 2026-09-30

### Added

- Rate-limit Recovery: detected provider cooldowns fail with reset guidance by
  default. `/rate-limit-recovery on` opts the main interactive session into
  cancellable hibernation, with a countdown, a five-hour aggregate ceiling and
  bounded attempts. Escape/Ctrl+C cancels; Anthropic model switches retain the
  wait and use the selected model. Before retrying, the agent receives actual
  elapsed wait and UTC pause/resume timestamps. Ordinary transient retries are
  unchanged. Subagents never wait: one quota error fails fast with the provider
  and estimated reset, even if the parent opted in. Recognized native HTTP
  quotas also bypass configured transport retries without changing ordinary
  retry behavior or provider configuration.

### Changed

- Backgrounded subagents use Shell Jobs' compact handoff chips. Blocking waits,
  expanded tasks and reports retain their full rows.
- Codemode uses JavaScript tool-call cells marked `ƒ`, with observed status and
  elapsed time, bounded previews and per-call popup output. Overlapping call
  lifetimes are labeled `overlap`, not inferred parallel execution. Saved Pi
  metadata restores calls without inventing missing results. No scripts or
  tool behavior are changed. Its full-screen popup keeps Source and Result
  views fixed, follows the selected call as calls arrive, and copies the
  script without unsafe terminal controls or the retained call output alone.
- Subagent report bands show tokens (prompt, including cached, and output)
  beside cost and time. Reports saved earlier keep their cost and time.

### Fixed

- A child resumed by main's question that answered and then kept working
  delivered its final report silently, so an idle main never woke. Now only a
  run that answered main's resuming question and then just wrote its final text
  counts as already reported. Further tool work, any new input (steering, notes,
  its own subagents' reports) or a failure makes the report wake main. Even an
  already-answered report shows its band (cost, tokens, time), text folded.

## 0.11.5 - 2026-09-30

Windows Use for guests behind a VPN, and in the desktop session the user is
already using.

### Added

- A Hyper-V socket relay in the guest carries `windows_use` calls, session
  checks and server restarts without the guest's network. A full-tunnel VPN in
  the guest, or firewall rules that cut it off from the host, no longer cut
  Windows-MCP off. Setup installs the relay with the server, and an existing
  server gets it on its next call over the guest's IP. A relay that stops comes
  back within a minute or two, and a relay update that fails to start is rolled
  back to the previous version. Without a relay, calls use the guest's IP and
  port as before.

### Changed

- Setup sends its installer over Hyper-V key-value exchange and types only a
  short stub that carries the key and the installer's hash, about 650
  characters instead of 3,400. A setup took about three minutes live instead of
  seven and a half. The bootstrap clears the stub, which shows the key, off the
  screen before anything else. Without a working key-value exchange, all of it
  is typed as before.
- A setup works with the guest's VPN already up. A reinstall that can't reach
  the package index keeps an installed Windows-MCP from the same release line.
- A new session's first call takes about 3 seconds instead of 7 to 11. Warm
  calls take 130 to 180 ms instead of 1.1 to 1.8 s. Under WSL the host scripts
  run from a copy under the Windows `%LOCALAPPDATA%`, because read over
  `\\wsl.localhost` they started seconds slower.
- A stalled or stopped server is restarted through the relay without console
  input, and at once, instead of after a wait, once the guest has been up a
  while.
- In an enhanced VM Connect/RDP session, guest methods work in that session.
  Console input, which could take the session over, is refused, and console
  screenshots and OCR read Windows-MCP's image, scaled back to desktop pixels.
- Console typing sends one paired `TypeKey` per character with settled
  modifiers, and setup switches to its new key only once the whole command is
  queued, so a typing failure leaves the running server usable.

## 0.11.4 - 2026-09-29

### Changed

- Clicking a tool call, a shell job or a subagent opens it over the full
  terminal instead of in a box in the middle. All three share one view: a
  title bar with copy buttons and `✕`, the live band, a scrolling body with a
  scrollbar and a row of keys. Esc, `q` or `✕` closes it; there is no outside
  left to click. Up and down, `j` and `k`, page keys, space and `b`, `g` and
  `G` scroll. The subagent view has no letter keys, since letters go to its
  message box.
- Copy buttons: a tool call copies its command (or path) and its output, `c`
  and `o`; a shell job its command and its whole log, `c` and `o`; a subagent
  its task and its report. Text dragged across the view copies just what it
  shows, without borders, the scrollbar or the transcript behind it.
- Pi's `[compaction]` block is a purple band like a tool row's: why it ran
  (`auto`, `manual` or `overflow`), the context size before and an estimate
  after, its cost and how long it took. The summary's first three lines sit
  under it on Pi's compaction purple; a click or ctrl+o shows all of it.
  Timing and sizes survive a resume; older compactions show the size before
  and the cost.

### Fixed

- A tool popup showed a single command twice, in its band and above the
  output.
- Popups sized to their content and moved when a chain step was picked, so
  the next click could miss. The view's layout is now fixed.
- In a small terminal a popup lost its details, its keys, its scroll
  position or its bottom edge.
- A prompt Pi shows while a popup is open (a confirmation, a choice) was
  hidden behind it. The view steps aside until the prompt is answered.
- The subagent inspector could open twice; it now opens one at a time, like
  the other popups.
- `/jobs <id>` took two Enters when the id was already complete.

## 0.11.3 - 2026-09-29

### Fixed

- After `/reload` (as after `pi update`), the history above drew in Pi's own
  style: plain tool boxes, no step lists or job chips, full thinking blocks
  and no copy labels; only new rows looked right. Pi rebuilds the transcript
  before extensions start again, so pi-extras now rebuilds the rows drawn in
  between once it is ready.

## 0.11.2 - 2026-09-29

### Changed

- Chained bash commands: the running step's line breathes gently, and each
  step that finishes flashes green, red or amber and fades back, so quick
  steps read as a wave down the list. Reduced motion keeps both still.
- Thinking tails run the block's lines together, joining paragraphs and list
  items with `·`, so the three lines hold as much of the thinking as fits
  instead of spending them on list items and gaps.
- Starting a background job leaves a small chip, `↳ Run unit tests  in
  background`, set in from the edge, instead of a full-width row that looked
  like any other call. It takes the job's outcome and time when it ends.

### Fixed

- Output previews no longer say `… 1 earlier line`: a single hidden line is
  shown in the row the hint would take. This covers bash and step output,
  write previews, edit diffs, search results, computer use, other tools' rows
  and job logs.

## 0.11.1 - 2026-09-29

### Fixed

- A child that asked two agents at once lost one of the questions and stayed
  blocked, shown as `thinking`, until the reply timeout. A child can now wait
  on several agents, and a child's report answers its parent's open question
  to it.
- A child main was waiting on (`wait: true`) could ask main a question main
  could not answer until the 10-minute timeout. The question now ends the
  wait. That child's notes to its waiting parent are refused with advice to
  put them in the report.
- `/subagents stop <name>`, `/subagents stats` and other complete commands
  ran only on a second Enter; the completion menu took the first.
- The inspector's message box is always live: type and press Enter. Esc
  clears a draft or closes, ctrl+x twice stops the agent (it was `x`), and
  pastes and kitty-protocol keys work. Letters are no longer shortcuts.
- A waited-on child's row shows only its report, and reports and messages
  render Markdown. ctrl+o shows a background child's whole task instead of
  text written for the model.
- After main asks a finished child something, the run's report no longer
  repeats the answer on screen; it goes to main's context only.
- A child's band says `compacting context` while Pi compacts it.
- Wording: `queued` on a queued child's row, `+1 more agent`, `1 more line`,
  `1 run`, and `Stopped before it wrote a report.`; the `/subagents` picker
  says `finished`, adds spend, time and task, and fits one line.

## 0.11.0 - 2026-09-29

Copy Blocks: one click copies a code block or quote from a reply.

### Added

- Copy Blocks. Code blocks and quotes in replies are drawn as cards on a
  background of their own, with a `copy` label. In fullscreen mode a click on
  a code block's header or a quote's label copies the block's exact text:
  tabs kept, and quotes without their `>` markers or wrapping. `/copy-block`
  copies the last block of the latest reply, or the nth, from the keyboard.
  `PI_COPY_BLOCKS=off` turns it off.

## 0.10.2 - 2026-09-29

### Fixed

- A subagent the agent waits on (`wait: true`) showed twice, in its tool row
  and above the editor, and the tool row lacked context, cost and a line for
  what the child is doing. It now shows once, in the tool row, with all of it.
- The context share in a subagent's band reads `ctx 12%` instead of a bare
  percentage.
- A child resumed by a message reported the time since it was first started;
  each run is now timed on its own, and its report names the message that
  started it without the delivery boilerplate.
- When main asked a finished child a question, the child's answer woke main
  and then its report woke main again with the same answer. That report is now
  appended without a new turn.

## 0.10.1 - 2026-09-29

### Fixed

- Subagents stays off, with one notice, when another extension such as
  pi-subagents already provides a `subagent` tool. It used to skip only that
  tool and still add `message`, which then had no agents to reach.

## 0.10.0 - 2026-09-29

Subagents: background child agents on the model of your choice, which talk to
the session and to each other, with a live band per agent.

### Added

- Subagents. The `subagent` tool starts a child agent: a separate Pi session
  on one of your scoped models, with a fresh context (or a condensed copy of
  the conversation), in the background by default. Its report arrives as a
  message; `wait: true` blocks for a quick check, and `readOnly: true` takes
  away edits and shell commands.
- A model guide, `~/.pi/agent/subagent-models.md`, says which model suits
  what. It goes into the tool description at session start and on `/reload`
  only, so it never busts the prompt cache mid-session. `/subagents guide`
  edits it. Thinking levels come from Pi's `modelThinkingLevels`.
- `message` between every agent: main, children, and siblings by name, or
  `all`. A running agent reads it after its current tool call and a finished
  one resumes with its context. Children can ask and wait for an answer; main
  never waits, and a child's question wakes it. Reports from children started
  in the same run arrive as one message.
- A band per agent above the editor with its model, what it is doing, context
  used, spend and time, children nested under their parent, and notes queued
  for main until they reach the transcript. `/subagents`, or a click on a
  band or row, opens an inspector with the agent's live transcript, where you
  can write to it or stop it; main is told what you wrote.
- Status Plus counts children's usage in its totals as they run.
- A run log, `~/.pi/agent/subagents/runs.jsonl`, and `/subagents stats` to
  compare models by runs, time and cost.

## 0.9.2 - 2026-09-29

Status Plus, checked against every recorded session: it now matches the
transcripts to the cent wherever they link their spend.

### Fixed

- Status Plus charges compactions, branch summaries and Pi's cache refreshes.
  Pi bills them but records their usage outside replies, and the footer
  skipped them; compactions alone were about 5% of real spend. They are
  charged to the model that ran them and count as no turn.
- Subagent children that a workflow notice, incremental child notice or
  supervisor request names only in its text are charged, when their session
  sits under this session's folder. A child reachable under two run ids, its
  own session and another run's artifact copy, is charged once.
- The cache clock follows the lifetime the newest cache write actually got.
  Anthropic-compatible proxies such as Meridian write hour-long entries
  whatever Pi asked for, so a warm cache read cold after five minutes.
  `PI_CACHE_RETENTION` still decides when the transcript doesn't say.
- A request refused before its prompt was read no longer blanks the cache hit
  rate or restarts the cache clock, and tool calls in a failed or aborted
  reply, which never run, are no longer counted.
- Context Pi can't size yet, as after a compaction, shows `?` rather than 0.
- A cost recovered for a reply saved without one prices hour-long cache
  writes at twice the input rate, as Pi does.
- Pi's cache refreshes during a long tool call no longer tick live airtime.

## 0.9.1 - 2026-09-29

Windows Use, after a night of live agent runs against a Hyper-V guest.

### Added

- `PI_WINDOWS_USE_VMS` limits `windows_use` to the VMs it names (for example
  `"Win11,Test Lab"`, matched case-insensitively): others are left out of
  `win.vms()`, and calls naming them fail before reaching the host. With one
  VM allowed, calls may leave out `vm`.
- `win.console.ocr({ vm })` reads a VM's screen with Windows OCR on the host,
  as `(x,y) text` lines whose centers can be clicked. It reads what the UI
  tree can't: apps running as administrator, custom-drawn windows, UAC and
  sign-in screens, and it needs no model that takes images. It reads the
  screen at twice its size, a quarter at a time, where small UI text and
  text over a photo wallpaper come out right far more often.
- `win.uac({ vm, answer })` answers a UAC prompt from the console. It never
  types a password.
- `PI_WINDOWS_USE_ELEVATED=on` runs Windows-MCP with the guest user's
  administrator rights: `win.powershell` and the apps `win.app` launches run
  as administrator, and its input reaches apps running as administrator. A
  server set up with other rights is reinstalled on the next call. MMC
  consoles' UI trees remain unreliable (Event Viewer crashed, Services
  stalled), so agents are pointed to PowerShell and OCR for them.
- Snapshots mark windows Windows-MCP can't see into, such as apps running as
  administrator, and point to the console methods, which reach them.

### Changed

- `win.powershell` returns `{ output, status }` rather than Windows-MCP's
  text. A `timeout` over 540 seconds, longer than a call may run, is refused
  with how to run the command in the background instead.
- Snapshot text is about 40% shorter: no box drawing, one line per window,
  and no lines that say nothing on a single-display guest. Lines past 2,000
  characters, such as a document's whole text, are cut. Runs of one-word
  elements, as rich text boxes and translated pages list them, read as one
  line.
- `win.type` without coordinates types into the focused control by pasting,
  exactly (any characters, several lines), and restores the clipboard.
- `win.sleep(ms)` takes a plain number. Guest calls have limits of their own
  (30 seconds for a snapshot) instead of ten minutes for all.
- `win.console.scroll`'s `amount` counts wheel notches, as `win.scroll` does.
- `win.app` launches the Start menu app a name means: its exact name, or
  words only it has. Windows-MCP matched names loosely and reported the name
  it was given, so asking for "System Management Console" started Print
  Management and said the console launched. A name no app has now fails with
  the nearest ones, and nothing starts.
- A `win.call` that names no Windows-MCP tool, or gives wrong arguments,
  fails with the server's own list of tools and their arguments.
- Setup opens PowerShell from the Run box instead of Start search, and types
  the installer, which carries the server's key, only once OCR reads an
  administrator's PowerShell on the console. It installs Windows-MCP 0.8.6 or
  a later 0.8 release.
- With a model that takes no images, results say that emitted images were
  left out.

### Fixed

- A snapshot stalled by Start or its search, which can stop answering UI
  Automation, restarts them and is taken again, instead of failing for good.
  A snapshot stalled by another window names it.
- A Windows-MCP that answers nothing is restarted from the console's Run box,
  instead of leaving the agent without it. A live run lost half an hour to this.
- A VM locked between lock checks is signed back in before a snapshot,
  instead of the agent getting a picture of the lock screen.
- A restart inside Windows no longer reads as a stopped VM: Hyper-V's brief
  "shutting down" is waited out, a snapshot Windows restarted under is taken
  again once the guest is back, and the first snapshots after it get longer.
- A display that went to sleep is woken before recovery and console captures,
  which read a black or stale screen before.
- A `win.app` launch whose window Windows-MCP lost track of says the app may
  have opened and to look before launching it again, instead of reading as a
  failure that agents answered with a second copy.
- Alt+F4 through `win.key` or `win.console.key` is refused while the
  desktop or taskbar is in front, where it opens Shut Down Windows. A window
  switch that silently didn't take led there in testing.
- `win.console.scroll` and `win.console.drag` failed on every call.
- Console key combinations let go of every key even when a press fails.

## 0.9.0 - 2026-09-28

### Added

- Windows Use (opt-in, `PI_WINDOWS_USE=on`, Pi in WSL on a Hyper-V host): a
  `windows_use` tool that runs short scripts against the host's Windows VMs,
  batching calls like `computer_use`. `win.snapshot`, `win.click`, `win.type`,
  `win.powershell` and the rest act inside the guest through Windows-MCP,
  with its UI Automation tree; `win.console.*` drives the VM's screen, keyboard
  and mouse through Hyper-V, also on lock, sign-in and UAC screens. The first
  call to a VM installs Windows-MCP in it through the console, with nothing to
  configure, and later calls sign a locked or rebooted VM back in, wait out a
  restart that installs updates, and repair a stopped server by themselves.
  They never click on a desktop in use. A call whose connection drops mid-way
  is not repeated, since it may have run. A failed install stops with the
  guest's reason within seconds. `win.sleep` paces console steps.
  `/windows-use` lists the VMs.

### Changed

- `emitImage` in `computer_use` scripts also takes the whole result that
  carries a screenshot, not only its `.screenshot`.

## 0.8.3 - 2026-09-26

### Changed

- Usage Guard keeps long runs going past a limit instead of ending them.
  When the window near its limit resets within five hours
  (`maxWaitSeconds`), a weekly window in its last hours included, the final
  warning tells the agent to finish what fits, then sleep through the reset
  in a background job and continue. The sleep
  ends three minutes after the reset (`resumeMarginSeconds`, was five). The
  `usage` report marks such resets `waitable`.
- Usage warnings no longer push short tasks to stop half done. The first
  band is advance notice only, and a reset days away asks the agent to
  finish small remaining work before stopping at a clean checkpoint. A
  session budget still stops, since the user set it.

## 0.8.2 - 2026-09-26

### Fixed

- A tool popup or job inspector that Pi takes off screen without closing it,
  as `/reload` and session switches do, now lets go by itself. Before, it
  could keep redrawing the screen every frame, swallow clicks while another
  extension's overlay was open, or stop rows from opening popups at all.

## 0.8.1 - 2026-09-26

### Fixed

- Clicking and selecting text work again after a popup closes. Closing a
  tool popup or the job inspector left behind the piece that closes it on a
  click outside, and it went on swallowing every left click in the
  transcript: rows stopped opening popups and text couldn't be selected until
  Pi restarted. If clicks have already stopped in a running Pi, restart it
  once after updating; `/reload` isn't enough.

## 0.8.0 - 2026-09-26

### Added

- Every tool row gets Tool Display's band, not only Pi's built-in tools.
  Other extensions' tools (MCP, subagents, web access, goals and the rest)
  keep their own words: the band shows the line the tool would draw for its
  call, with the time and any failure in the right rail, and under it sit the
  first four lines of the tool's own result. Click a row for a popup with
  every argument and the whole result. `/tool-display others off` gives those
  rows back to their own renderers.
- pi-extras's own tools get layouts of their own. A web search row shows the
  query and how many results came back, with the first three under it. A
  computer use row names the apps and counts the calls and screenshots, and
  says `failed` or `not allowed` in words instead of marks. A usage row answers
  in its band, each window's use amber from 80% and red when spent, instead of
  a page of JSON.

## 0.7.2 - 2026-09-26

### Fixed

- Long sessions no longer lag. 0.7.1's thinking tail wrapped every thinking
  block in the transcript again on every frame, so anything that moved (a
  running tool, the spinner, streaming text) made Pi redo that work many times
  a second. Each tail is now drawn once, and a long block is wrapped from its
  newest paragraphs rather than from the top. Replaying a long session, CPU
  while a reply streams fell from 90% to 15%, against 32% for Pi on its own,
  and while a tool runs from 45% to under 4%, against 10%.
- A finished thinking block is no longer wrapped again for every token of the
  reply that follows it.
- Everything that animates (tool bands, the phase spinner, the Shell Jobs
  widget, popups) ticks off one shared frame timer, so Pi draws one frame for
  all of them instead of one per timer. While the phase spinner covers Pi's own
  working loader, that loader is held still instead of redrawing the screen on
  its own timer. A running tool now costs about 11 frames a second instead of
  23.
- The Status Plus footer reads context usage and the session name only when the
  session or model changes, not on every frame, formats its clock once a
  minute, and hashes messages only when there are subagent sessions to tell
  them apart from.
- A thinking tail that would start on the blank line between two paragraphs
  starts at the next paragraph, instead of showing `…` on a line by itself.

## 0.7.1 - 2026-09-26

### Changed

- A thinking block's tail is just its text: no `Thinking...` or `Thought`
  label and no line counting what is hidden. Up to three lines show whole; a
  longer block shows its newest three, the first starting with `…`. Click it,
  or press ctrl+t, to read all of it.

## 0.7.0 - 2026-09-25

### Changed

- Thinking shows as a live tail by default: `Thinking...` while it streams and
  `Thought` once done, then only its newest three lines, with a line saying how
  many earlier ones are hidden. Click a block to read all of it; ctrl+t does
  the same for every block. `/tool-display thinking collapsed` brings back
  Pi's label, and `/tool-display thinking full` shows everything.
- A write row shows the last three lines of the file instead of the first ten,
  so a streaming write shows what is being written now.
- Everything under a tool row's band sits on a gray panel, so each call reads
  as one block apart from the conversation. Shell Jobs rows get the same.
- Popups, including the Shell Jobs log, sit on a lighter panel and close with a
  click outside them.

### Fixed

- Running tool bands are easier to see. 0.6.0 drew the fill and the sweep at
  about half the intended strength, so a command in progress looked nearly
  still. Background job bands above the editor get the same fix.

## 0.6.0 - 2026-09-25

### Changed

- Tool Display is redesigned. Each tool call is now one colored header band
  instead of a box: green when it worked, red when it failed, amber when it
  timed out, gray when it was stopped. Failures are named in words on the right
  (`exit 1`, `timed out`), next to the time. While a command runs, its band
  fills toward the timeout and warms as the timeout gets close; without a
  timeout it sweeps. Times of 10s or more are drawn in a warmer color.
- The `boxed` and `compact` densities are gone, along with the ✓ and ✗ marks.
  `/tool-display` now has `on|off`, `chains on|off` and `motion full|reduced`.
  A saved density setting is ignored.
- Shell Jobs are named after their titles: a job titled "Run unit tests" is
  `run-unit-tests`, not `j1`, and the model is asked to call jobs by their
  titles. Old `j1` ids from a resumed session still work. Job rows, completions,
  the widget above the editor and the job popup use the same bands. A running
  job's transcript row stays still, and its widget band is the one that moves.
  A completion is one line until you click it, and a job stopped with
  `shell_job kill` reads `stopped` in gray rather than as a failure.

### Added

- Click any tool row to open a popup with the whole call: the full command,
  all its output, and, for a chained command, each step. Esc or `q` closes it.
  ctrl+o still expands rows in place.
- Chained bash commands (`a && b || c`) are shown step by step, each with its
  own status and time, so you can see which step failed and which never ran. A
  leading `cd` is shown as the location. To time the steps, Tool Display adds
  marker lines around each step and removes them from the output before the
  model sees it; the command the model wrote and the output it reads are
  unchanged. Commands it can't split safely run as written.
  `/tool-display chains off` turns this off. `docs/security.md` describes the
  rewrite.
- Click the tool count in the Status Plus footer to count each step a chained
  command ran; click again for one per call. `/tool-display count steps|calls`
  does the same where the terminal sends no clicks.
- These notes. The first new session after an update shows what changed in
  pi-extras, once per version. `/pi-extras changelog` shows them again.

## 0.5.0 - 2026-09-25

### Added

- Tool Display, a new extension that redraws the rows for Pi's built-in tools.
  Bash rows highlight the command, collapse long scripts to their first lines
  and put the run time and exit code in the header. Read rows show how many
  lines were read, edit rows show `+added −removed` and collapse long diffs,
  write rows show the line count, and grep, find and ls rows summarize what
  they found. The model sees the same tools and results.
- `/tool-display` switches every row between `boxed` (Pi's look, the default)
  and `compact`, which replaces the box with a status mark and halves the
  height of one-line rows. The choice is saved in `pi-extras.json`.
  `PI_TOOL_DISPLAY=off` turns the extension off.

## 0.4.1 - 2026-09-24

### Added

- `/computer-use` opens a panel with the client's status, an apps mode and a
  checklist of the apps the agent may always use. Check and uncheck several
  apps at once, filter by typing, and save together; widening access asks for
  confirmation first. Checking an app ahead of time lets headless runs use it.
  The checklist edits the Computer Use service's approvals file the way the
  ChatGPT app does, and only when the file has that exact format.
- An apps mode for every Pi session: Ask per app (the default), Allow all,
  which approves every app for the client session without asking or storing
  anything, and Allow none, which refuses every computer use call. The
  checklist is kept while either override is on.
- Computer use tool rows show the script as highlighted code and a live
  timeline of its Computer Use calls, each with its app, target, time, client
  startup and approval.

### Changed

- The app approval dialog is drawn by pi-extras instead of as an all-accent
  select list, defaults to "Don't allow", shows the service's risk warning for
  apps such as browsers, says the agent is asking rather than
  ChatGPT, and says that "Always allow" also applies to ChatGPT and Codex.
  "Allow once" is now "Allow for this session", which is what it did.
- A headless run that is denied an app tells the agent how to allow it.

### Fixed

- Cancelling a computer use call while its approval dialog was open left the
  dialog up, and answering it could still allow the app. The dialog now closes
  and a late answer is ignored.
- Requests from the Computer Use service other than a plain app approval, such
  as a URL to open, were shown as an app approval, and allowing one accepted
  it. They are now declined without asking.
- A script that fired many Computer Use calls in parallel could exceed the
  50-call limit.

## 0.4.0 - 2026-09-23

### Added

- Computer Use, an opt-in macOS extension: `PI_COMPUTER_USE=on` adds a
  `computer_use({ code })` tool that operates Mac apps through the signed
  Computer Use client the ChatGPT app installs. It runs as a launchd job in the
  desktop session, so it works from a local terminal and over SSH. Each app
  needs approval on first use; `/computer-use` shows what is missing. Off by
  default and not registered on other platforms.

## 0.3.6 - 2026-09-23

### Fixed

- The Kagi pacing tests no longer depend on timer punctuality, which made both
  0.3.5 CI runs fail on slow runners. The extension behaves as in 0.3.5; its
  pacer only gained a test clock.

## 0.3.5 - 2026-09-23

### Changed

- Kagi searches run up to four at once instead of one at a time, so a batch of
  four takes about as long as one (about 1.5 s instead of 5.6 s). Request starts
  stay at least 150 ms apart and are capped at 30 page requests a minute; a
  search that would wait past its deadline for that pace fails with a pacing
  error. A rate limit or challenge still stops every waiting search.
- The Kagi tool no longer makes Pi run the rest of its tool batch one at a
  time. Identical queries in flight share one request.

## 0.3.4 - 2026-09-23

### Changed

- The README image is a 110 KB WebP instead of a 1.8 MB PNG, and the social
  preview PNG is now render output ignored by git. Both PNGs were removed from
  the history, which makes a clone about 2.3 MB smaller; the `v0.3.3` tag was
  moved to the rewritten release commit. The package itself is unchanged from
  0.3.3.

## 0.3.3 - 2026-09-23

### Added

- The README opens with a preview image rendered from a real Pi session.
  `npm run preview:render` re-stages and re-renders it, and
  `npm run preview:check` reviews it; every minor or major release now
  includes a fresh one. The package itself is unchanged from 0.3.2.

## 0.3.2 - 2026-09-23

### Fixed

- Two voice tests failed on Node 22 because they waited on a timer that
  deliberately does not keep the process alive. The package itself is
  unchanged from 0.3.1.

## 0.3.1 - 2026-09-23

### Changed

- After you stop, a voice wait longer than a second is labelled with what it is
  waiting for (starting voice, loading the speech model, or transcribing) and
  that Esc cancels.
- The status-plus footer renders about 12 times faster. It rebuilt its date
  formatters on every frame, which cost CPU whenever the screen animated.
- The package is type-checked in CI with strict TypeScript.

### Fixed

- Voice no longer drops speech recorded while the model is still loading. Those
  chunks were marked done with no text, so only speech after the load was
  typed in.
- A dictation stopped during a slow model load now waits for the load (up to 5
  minutes) instead of timing out after 30 seconds. After that, the 30 second
  limit counts from the last progress, not from the stop.

## 0.3.0 - 2026-09-22

### Added

- Voice extension: hold or tap ctrl+space to dictate into the editor. Speech
  is transcribed locally in chunks while you talk (NVIDIA Parakeet through
  sherpa-onnx, or MLX on Apple Silicon), by one shared background daemon that
  exits when unused. `/voice` picks the mic and model and shows status. Setup
  runs in the background on machines with a microphone and skips models the
  disk cannot hold. Over SSH on a Mac, capture runs in the desktop session.

### Changed

- Phase Spinner hands the editor's top border to a voice recording while the
  agent is idle, and takes it back when a run or status starts.

## 0.2.1 - 2026-09-22

### Fixed

- Phase Spinner shows Pi's compaction, retry and branch-summary statuses in
  the editor border again. They were hidden because the spinner embeds Pi's
  status indicators but only drew its own phases. Each status gets its own
  spinner and an event timer; a retry keeps one timer across attempts, and the
  retried request shows its live phase with `retry n/m`.

## 0.2.0 - 2026-09-22

### Added

- Usage Guard extension: `usage` tool, `/usage` command, session budgets
  ("work until 60% of the weekly limit") and optional one-shot wrap-up
  warnings near a limit. Band warnings are off by default.

### Changed

- Status Plus shares its limit snapshots with Usage Guard, polls a provider
  faster near a threshold, backs off exponentially on failures, and reads
  model-scoped windows such as `seven_day_fable`.

### Fixed

- Usage Guard sends at most one wrap-up per window and reset cycle, even when
  a proxy recomputes the reset time on every fetch.
- Per-minute rate limits from response headers never trigger warnings.

## 0.1.0

- Initial release: Status Plus, Phase Spinner, Shell Jobs, Bash Default
  Timeout, Kagi Search and the Quiet theme.
