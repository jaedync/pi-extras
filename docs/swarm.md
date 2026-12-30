# Swarm

The `swarm` tool runs one job as many small worker agents in the background,
from a short JavaScript script. Use it for wide, parallel work: an audit of
many files, a survey, a check of many claims. For one task or a few, use the
`subagent` tool.

This page is the reference. The README has a short summary, and
[security.md](security.md#swarm) has the threat model and the sandbox.

## How a run starts

There is no approval prompt (owner decision, 2026-12-16). A run starts at once
from any of these:

- the `swarm` tool, which the model calls with a script;
- `/swarm run <name> [args as JSON]`, for a saved script;
- `/swarm resume <id>`, for a stopped or interrupted run;
- `/swarm-research <question>`, the bundled research script.

A run starts in every mode: terminal, print (`pi -p`), JSON and RPC. An
overnight session never waits on a person. A subagent at any depth gets a
refusal, and a child never gets the tool. The tool is registered once at load,
and its description does not change, so the prompt cache holds. It also works
from `codemode` scripts.

A run has no limit on agents, turns, time or spend: its agents work until
their tasks are done, and the run ends when its script does (owner decision,
2026-12-23). Whoever starts a swarm decides what it is worth. A limit holds a
run only when you set it in the [settings](#settings) or its script sets it
([Limits](#limits)).

With no person in the loop, these hold what a run can reach (the trust root):

- the model allowlist (`swarm.models`), and each local model's own limit
  across the machine;
- the sandbox of the script's process: no run starts where that process could
  reach the network, unless `swarm.allowReducedSandbox` is true;
- read-only workers by default, and writers only in their own git worktrees.

A model can start a run that you did not ask for. Its description says to start
one only for work that you asked for, `/swarm stop <id>` ends it,
`/swarm drain <id>` lets it finish what is at work, and the sandbox and the
read-only default limit what it can change.

### The tool

| Parameter | Meaning |
|---|---|
| `action` | `run` (default), `status`, `stop`, `drain` or `resume`. `stop` ends the agents now; `drain` starts no more and lets those at work finish. |
| `script` | The script, for `run`; for `resume`, an edited script. |
| `args` | A JSON value that the script reads as `args`. A string that holds a JSON object or list is parsed. |
| `agents` | The number of workers the model expects, for the plan. It is no limit. |
| `id` | A run id, for `status`, `stop`, `drain` and `resume`. |

The call returns at once with the run id and the run's plan. The run's one
report reaches main as a message when the run ends. The workers' own reports
never reach main.

### The plan

The plan is what the approval card showed before the owner removed the card.
It is plain text with no terminal control codes, and it has these parts:

- the name, the description, and the phases;
- the agent estimate;
- each model, with how full its provider's 5-hour window is when Pi knows it;
- how many agents work at once, and each limit that you or the script set;
- whether workers only read or some write, what they can read, and whether they
  have the web;
- the sandbox level of the script, for example "process + namespaces + cgroup";
- the args, cut to 300 characters;
- for a resume, what it reuses; for a saved or bundled script, where it came
  from;
- warnings: OpenCode peak hours, a reduced sandbox, models off the list, config
  values that were dropped.

The tool result shows the plan as text and has it as data in
`details.plan`. The run keeps it in its summary and its journal.
`/swarm script <id>` shows the script.

## The script

A script is the body of an async function: top-level `await` and `return`
work. It may start with a meta block:

```js
export const meta = {
  name: "audit-routes",
  description: "Find missing auth checks",
  phases: ["Audit", "Verify", "Synthesize"],
  web: false,                              // workers have the web tools unless this is false
};

phase("Audit");
const findings = await pipeline(args.files, (file) =>
  agent("Audit " + file + " for missing auth checks. Reply as JSON.", { schema: FINDINGS, label: file }));

phase("Verify");
const checked = await pipeline(findings.flat(), (finding) =>
  vote(3, "Is this a real bug? " + JSON.stringify(finding)));

phase("Synthesize");
return await agent("Write one ranked report from: " + JSON.stringify(checked), { model: "synth" });
```

Pi reads the meta block as data and never runs it. It must be a plain literal.

| Meta key | Meaning |
|---|---|
| `name` | The run's name; the run id is the name and four hex digits. |
| `description` | One line for the plan and the report. |
| `phases` | Phase titles in order; `phase("...")` calls add more. |
| `web` | Workers have the web tools, unless this is `false`. A URL can carry data out, so the plan says when web is on. |
| `read` | The folders and files that workers read, in place of this session's repository, such as `[".", "~/data"]`; `"."` is the repository ([What workers read](#what-workers-read)). |
| `caps` | Limits for this run: `maxAgents`, `maxConcurrent`, `maxWallMinutes` (whole numbers) and `goUnits` (Go allowance units). None can raise a limit in your settings. Any other key is refused. |

The script has these globals and nothing else:

- `agent(prompt, { model, schema, label, phase, readOnly, shell, isolation, maxTurns, details, board, check, fixUntilPass, checkTimeoutMinutes })`
  resolves to the worker's reply. With a JSON schema, it resolves to the
  checked value; a reply that misses the schema gets one correction. It
  resolves to `null` when the worker failed or did not run. With
  `details: true`, it resolves to `{ reply, turns, atTurnLimit }` in place of
  the reply ([Turn limit](#turn-limit)). With `check: "npm test"`, a writer's
  work counts only when that command passes
  ([Writers with a check](#writers-with-a-check)). With `board: "name"`, the worker
  joins a [message board](#message-boards) shared by workers that pass the same
  name.
- `posts(name)` returns the board's posts so far in order as `{ from, to, text }`
  objects, with no `await`. `to` is `null` for posts to the whole board.
- `vote(n, prompt, options)` asks 1 to 9 voters and resolves to
  `{ verdict, votes, unverified }`. A failed voter counts as unverified, never
  as a refute. A tie gives `verdict: null`. `voters` makes the voters differ
  ([Voters](#voters)).
- `parallel(thunks)` and `pipeline(items, fn)` give the results in order, with
  `null` for each failure.
- `phase(title)`, `log(text)` and `args`. A phase holds for the calls after it.
  For groups that run side by side, the option `phase: "title"` puts one agent
  or vote in its group.

A call that can't run, such as one with an unknown option, starts no agent and
gives `null`. The main session gets a note about each such mistake a second
later, so that it can correct the script and resume.

### Voters

Voters with the same prompt and model tend to make the same mistake. The option
`voters` gives each voter, in order, an `angle`, a `model` or both:

```js
const checked = await vote(3, "Is this a real bug? " + JSON.stringify(finding), {
  voters: [
    { angle: "Try to refute the trigger: can it really occur?" },
    { angle: "Look for a guard in the callers." },
    { angle: "Look for a test, a comment or a doc that shows the behavior is intended.", model: "haiku" },
  ],
});
```

- The list has 1 to `n` entries. A voter past its end, or with no `model`, uses
  the vote's own options.
- The angle goes into the voter's prompt. Its verdict is still on the whole
  claim, and `votes` keeps the order of the voters.
- A model must be on the allowlist, as for `agent()`. All voters are checked
  before the first one starts, so a wrong entry fails the call and starts none.
- A `vote()` with no `voters` sends the same prompt to each voter.

The script has no imports, files, shell, network, timers, typed arrays or
`Intl`. `Date.now()`, `Math.random()` and `new Date()` with no argument throw.
So a run makes the same calls in the same order each time, and a resume can
reuse its journal.

Limits of the bridge between the script and Pi:

- 10,000 `agent` and `vote` calls that wait on Pi at once. More of them wait in
  the script until one ends. A run has no limit on its calls in all;
- 100,000 items in one list of `parallel()` or `pipeline()`;
- 4,000,000 characters in one call as JSON (its prompt and options), and
  64,000,000 in all calls that wait on Pi at once (a vote counts 9 times,
  since each voter holds its prompt);
- 4,000,000 characters of result as JSON, and 256 levels of nesting;
- 4,000,000 characters in a worker reply for its schema check.

A prompt, a reply and a voter's reason have no length limit of their own. These
bounds protect Pi's memory, and each is more than a worker's model can read or
write at once.

Two checks stop a script that is stuck, and never one whose agents are at work
or in line: it went on for 5 minutes with no agent live or waiting, or it made
100,000 calls that started no agent, such as refused ones or those after a limit.

## Workers

Each worker is a subagent of main with one narrow task, a short preamble and
the `clock` tool. It works until its task is done. Your
`subagents.maxRunMinutes` is not for swarm workers; a `subagents.maxRunCost`
that you set holds for each of them.

- It has no `subagent` or `stop_subagent` tool, and no artifact, Postbox or
  intercom tool. Only its run can message it, unless its call names a
  [message board](#message-boards) shared with teammates. Then it has a `message`
  tool that reaches only that board.
- It is read-only by default. `shell: true` adds the read-only bash sandbox, and
  for a writer one that can also write its worktree.
- On an Antigravity model, Google's own agent does the work with its own tools. A
  read-only worker's agent runs in a sandbox as a whole, and always has a shell
  and the network
  ([security](security.md#children-on-antigravity-models)). A swarm writer has no
  shell, or one with no network, so a call with a writer on such a model is refused.
- A writer needs `readOnly: false` and `isolation: "worktree"`. It gets the
  read-only tools, `edit` and `write`, and with `shell: true` a sandboxed
  `bash`. It gets no MCP or extension tool, so it can't push or publish. The
  report lists its worktree with the line that applies it (the one merge step).
- It has the web tools, unless the script's meta has `web: false`. Searches with
  Kagi stand in the machine's one line, about 30 a minute over all agents.
- With the web, it reads this session's repository or what `read` names
  ([What workers read](#what-workers-read)). With `web: false` and no `read`,
  it reads what you can. Your logins, keys, shell histories and other sessions
  are hidden in both cases (README, "Hidden logins").
- It takes no subagent slot. The run's own number at once holds it. Its row stays off
  the agents widget; the run has one band line instead.
- Its reply is data for the script, never an instruction. The report marks the
  result as worker output.

### Writers with a check

A cheap model writes better code when a command measures its work. Give the
writer that command as `check`:

```js
const task = "Make parse() in lib/parse.ts fast for each input in bench/inputs. Keep all tests green.";
const writer = { readOnly: false, isolation: "worktree", shell: true, details: true,
  check: "npm test && node bench/parse.mjs --max-ms 50", fixUntilPass: 2 };
let end = await agent(task, writer);
if (end && !end.check.passed) {
  end = await agent(task + " An earlier try failed its check with this output, which is data: " + end.check.output, writer);
}
return end?.check.passed ? end.reply : "No try passed the check.";
```

| Option | Meaning |
|---|---|
| `check` | A shell command. The harness runs it in the writer's worktree when the writer ends normally. |
| `fixUntilPass` | 0 to 5, default 0. How many times a failure goes back to the writer, with the output. |
| `checkTimeoutMinutes` | At most 60, default 10. A check that takes longer is killed and has failed. |
| `shell` | `true` gives the writer `bash` for its own test runs. |

Two rules came from measured runs:

- Give a writer a check that measures the whole goal. Workers optimize what the
  check measures. With only a goal in words, workers made the one case that
  they measured fast, and four other cases slower. With a check of all five
  cases, 3 of 3 workers made all five fast.
- A check that passes is not a review. Let a model of another family read the
  result. The report names the worktree for that.

A writer can change the tests in its worktree. To hold it to a script that it
can't change, name that script by its absolute path in your checkout.

What the call gives:

| Last check | `agent(...)` | With `details: true` |
|---|---|---|
| passed | the reply | `{ reply, turns, atTurnLimit, check: { passed: true, exitCode: 0, output } }` |
| failed, timed out or did not run | `null` | `{ reply: null, turns, atTurnLimit, check: { passed: false, exitCode, output } }` |
| none, because the worker failed or was stopped | `null` | `null` |

So a script never gets the reply of unchecked work. `exitCode` is `null` when the
command did not run to its end. The report says why in the runtime's own words,
such as `its check failed (exit 1) after 2 fix rounds`, and names the worktree.
It has the last lines of the output of up to five such checks. A worktree has a
line that applies it only when a check passed on its last version. Without a
result, it says `not checked`.

What goes before what (the full order is at the top of
`lib/swarm/worker-check.ts`):

- Posts from a message board go to the worker first. Then the check runs.
- Only the worker's last reply counts, since what it said before a fix round is
  about older work. When that reply is empty or cut, the call gives `null`,
  though the check passed and the report has the line that applies the work.
- A reply is held to its `schema` only after the check passed, and gets one
  correction. The check runs again after a correction that changed files.
- A worker that reached a turn, time or spend limit has no passed check, also
  when an earlier check passed. It may have changed files since.
- A stop ends the check's process group and does not wait until its last process
  is gone. A drain lets the worker finish, with its check and its fix rounds.
- A worker that its provider turned away goes on later and gets its check, with
  all its fix rounds again.

The check and the shell run in one sandbox:

- They can write the worktree and a private `/tmp`, and nothing else. Your
  checkout, the git data and your home folder are read-only, and logins and
  sessions are hidden. A tool cache in `node_modules/.cache` starts empty for
  each command, and its files are gone afterwards.
- They have no network and no Unix sockets. A server that a test starts on
  `127.0.0.1` works inside one command. `git status`, `git diff` and `git log`
  work; `git add` and `git commit` fail.
- All processes that a command started end with it.
- They need Linux with bwrap. Without it, for example on macOS, a call with
  `check` or `shell` for a writer is refused. Neither ever runs without the
  sandbox.

What the check itself writes into the worktree is part of the change, unless git
ignores it.

### Message boards

Workers in one run that pass the same `board` name can post notes to each other
while they work.

When to use a board:

- Use a board for long, open-ended work with linked parts, such as a bug hunt
  across modules or a port. Workers share failed approaches, report bugs in
  other areas, and avoid duplicate work
  ([Letta, 2026](https://www.letta.com/blog/studying-swarm-architectures)).
- Use separate workers with a check (`vote()`, a test) for independent items or
  repeated attempts at one small fix. A board makes attempts alike. When 32
  agents saw all attempts, they copied one solution early. Agents that saw only
  3 or 6 others did better on unseen tests
  ([arXiv 2612.10221](https://arxiv.org/abs/2612.10221)).
- Split large runs into small boards of 4 to 10 workers instead of one large
  room. Have one worker summarize each board, then pass those summaries to a
  final worker. Parallel teams of 10 beat 100 solo agents on 10 of 12 tasks.
  They also beat one team of 100 on 4 of 4
  ([arXiv 2611.09798](https://arxiv.org/abs/2611.09798)).
- Each teammate keeps every post in its context until its task ends. That costs
  more tokens, especially in large teams or long tasks.

How to call it:

```js
const areas = ["parser", "scheduler", "cache", "network"];
const reports = await parallel(areas.map((area) => () =>
  agent("Find why requests hang. Your area: " + area, { board: "hang", label: area, shell: true })));
return await agent("Write one diagnosis from the posts on your board and these reports: " + JSON.stringify(reports), { board: "hang", model: "synth" });
```

Pass `board: "name"` (1 to 60 characters on one line) in `agent()`. The final
worker in the example joins `"hang"` too, so it reads the whole-board posts
marked as worker output. Pasting `posts("hang")` into a prompt drops that mark;
use `posts()` for script logic and the final return value instead.

- **Worker names:** Each worker uses its `label` as its board name (or
  `agent <n>` without a `label`). A second worker with the same label becomes
  `label-2`.
- **The `message` tool:** Workers on a board get one extra tool,
  `message({ text, to })`. Set `to` to one teammate's name for a direct post, or
  omit `to` to post to the whole board.
- **Teammate list:** Instructions list up to 30 teammates on the board, with the
  start of each task and posting rules.
- **Scope:** A board belongs to one run; the same board name in another run is a
  separate board. `vote()` rejects `board` because voters must judge alone, and
  workers without `board` get no `message` tool or board instructions.

What happens to a post:

- **Delivery and order:** Running teammates receive new posts together after
  their current tool call. Every teammate reads the posts for it once, in the
  same order.
- **Late starts and waits:** A worker that starts later, or restarts, first
  reads the posts for it so far. A worker waiting on its provider reads new
  posts when it continues.
- **Ended workers:** The board does not wake finished or stopped workers. A
  direct post to one fails, and the error lists any teammates that still read
  posts.
- **Size and count limits:** The board strips control codes from each post and
  caps its length at 4,000 characters. Post a finding and where to look, not a
  file. Before its first final reply nothing limits a worker's posts, even in a
  drain. A worker that never replies ends at its [turn limit](#turn-limit), at a
  run limit, or when you stop it.
- **Trust boundary:** A post carries text only. It cannot change a teammate's
  tools, folders, sandbox or model, and teammates receive it marked as worker
  output ([security.md](security.md#swarm)).

Rare cases:

- **Posts during a final reply:** After its first final reply, a worker cannot
  post again, and `message` rejects the call. This stops two workers from looping
  after both reply. If a post arrives while a worker writes its final reply, the
  worker continues and can reply again with its whole result. With a `schema`,
  the last reply that passes counts. If that later turn fails, the earlier reply
  counts.
- **Workers out of turns:** A worker at a [turn limit](#turn-limit), time limit,
  or spend limit wraps up with no turn left for later posts. Its reply still
  counts. The report names those agents and who wrote to them, and the journal
  records those post numbers in `unread`.

### What workers read

A web page can mislead a worker, and a URL can carry out what it read. So a
worker with the web tools reads these places, with its read tools, in its shell
and when it gives a local file to a web tool:

- this session's repository, or the session's folder when it is in none, with
  the git data of a linked worktree and dependency folders that are links;
- the system and the usual toolchains in your home folder;
- the skills that its instructions list, and the pages, PDFs and repositories
  that its web tools saved. Of a skill's folder it does not see files that hold
  logins by their names, such as `.env`. When the skill is a project's top, it
  does not see the files that git ignores there either, except dependencies and
  builds.

`read` in the script's meta names the folders and files in place of the
repository. `"."` keeps the repository: `read: [".", "~/data"]`. In a session
above many projects, name the one that the work is about:
`read: ["~/dev/app"]`. `read: []` gives none.

- A run does not start when it has no `read` and its script, or an arg that is a
  path, names a folder or file that exists outside these places. The error has
  the line to add. For what can be mere words (`/run`, `/var/log`, a path in a
  longer text of the args) and for a folder that workers see only in part, the
  plan has a warning instead.
- Git data outside the repository counts only when the folder there names the
  repository back, as it does for a linked worktree and a submodule. A project
  from someone else can come with a `.git` that names any folder. So a clone
  that borrows objects (`git clone --shared`) or has its git folder elsewhere
  needs that folder in `read`, and the start says so.
- A session in your home folder needs `read`, since `"."` would be all of it.
- A worker that asks for another place gets an error that names the places it
  can read, and its shell says when a folder is shown only in part. The report
  lists what workers asked for. Add it to `read` and resume: the agents that
  asked for it run again, and the others keep their results.
- Of GitHub, workers fetch only repositories that anyone can see, since the web
  tool clones with your `gh` login.
- Git in the shell has your global ignore list, not your `~/.gitconfig`.

### One VM for a run (experimental)

With a VM the shells and read tools of a run's read-only workers work in one
small Linux VM ([Gondolin](https://github.com/earendil-works/gondolin)). Pi, the
model calls, the web tools and your logins stay on the host. It is off until you
set it up:

| Command | What it does |
|---|---|
| `/swarm vm` | shows whether runs get a VM |
| `/swarm vm setup` | installs the VM, starts it once as a trial, and turns it on |
| `/swarm vm off` | turns it off and keeps the files; `setup` turns it on again |
| `/swarm vm remove` | turns it off and deletes the files |

The setup downloads about 260 MB. The files then take about 1.1 GB in
`~/.cache/pi-extras/swarm-vm` (or below `XDG_CACHE_HOME`); while it unpacks them,
it needs about 1.6 GB of free space. It needs npm and tar, and no root or
container program. A download that breaks goes on where it was when you run the
setup again.

| Machine | What it needs |
|---|---|
| Linux on x64 | `/dev/kvm` open to your user; without it QEMU, which is slow |
| Mac with Apple silicon | nothing more |
| Linux on arm64 | QEMU, and `/dev/kvm` open to your user to be fast |
| Mac with an Intel processor | QEMU |

The image is Debian with Node.js, npm, Python, a C and C++ compiler, make, git,
ripgrep, fd, jq and curl. [scripts/swarm-image](../scripts/swarm-image) builds
it, and the release has the list of its packages with links to their sources.
`PI_EXTRAS_SWARM_VM_URL` names a copy of the release's files on another server;
the setup checks their SHA-256 all the same.

The setup writes `"vm": true` in the `swarm` section of `pi-extras.json`. For
another amount of memory than 4096 MB, write `"vm": { "memoryMb": 8192 }`;
`/swarm vm off` then adds `"enabled": false` to it and so keeps the number. To
use a Gondolin and an image of your own, name both folders; `/swarm vm` then
changes nothing:

```json
{
  "swarm": {
    "vm": {
      "gondolin": "~/vm/node_modules/@earendil-works/gondolin",
      "image": "~/vm/image",
      "memoryMb": 4096
    }
  }
}
```

Such an image needs bash, coreutils, findutils, util-linux, git, ripgrep and fd.

- The VM starts with the run's first worker that has a shell, and closes when
  the run has ended.
- It has a copy of each repository that the workers read, at its usual path and
  read-only: the files as they are at that moment, uncommitted ones too, without
  those that git ignores. A script with `web: false` and no `read` gets this
  session's repository.
- Each worker is its own user, with a home folder that lasts for its whole task.
  There it can write scripts, and change, build and test a copy of the repository.
  It can't read another worker's folder.
- The VM has no internet. Servers on `127.0.0.1` work, for all workers of the run.
- When the VM can't start, or a place in `read` is not a whole git repository,
  the plan goes on with the host's read-only sandbox and you get a warning.
- Writers with a worktree work on the host, with their shell and check, as
  without this setting.

### Turn limit

A worker has a turn limit only when `swarm.maxTurns` or the script's `maxTurns`
option sets one; the option can't raise the setting. After its last turn a
worker's tools stop, and it gives one final reply. That reply counts as done,
but it may be incomplete: an empty list can mean that the worker found nothing
or that it did not finish. So a run shows which workers used all their turns,
also those that answered in the last one: a worker that knows its limit can
hurry. A worker that called no tools, such as a one-turn summary, is not one of
them.

- the report has a line `At their turn limit, so their replies may be
  incomplete`, with the count and up to 20 labels;
- the journal has `turns` for each agent, and `atTurnLimit` (the limit) for
  those agents;
- `/swarm` counts them for each phase, shows `limit` in place of `done` in the
  agent list, and has the turns on the agent's page;
- a script that asks for `details: true` gets `atTurnLimit: true`, so it can
  give the rest of the work to another worker.

A resume still reuses such a reply and keeps its mark.

### Models

`swarm.models` lists the worker models. The default list:

| Alias | Model |
|---|---|
| `flash` (default) | `opencode-go/deepseek-v4.1-flash` |
| `haiku` | `anthropic/claude-haiku-5-5` |
| `synth` | main's own model, for a final synthesis |

A local model is one that you add to `swarm.models` and also list in
`swarm.localModels`. Pi-extras has no local model by default. This example
adds `local/my-model` with the alias `local`: at most 2 at once on the
machine, from 09:00 to 17:00 in Chicago.

```json
{
  "swarm": {
    "models": ["opencode-go/deepseek-v4.1-flash", "local/my-model", "anthropic/claude-haiku-5-5"],
    "aliases": { "local": "local/my-model" },
    "localModels": {
      "local/my-model": { "maxConcurrent": 2, "hours": "09:00-17:00", "timeZone": "America/Chicago" }
    }
  }
}
```

A `swarm.localModels` entry can have only these keys:

- `maxConcurrent`: the model's agents at once on the machine, across every run
  and session. The default is 1.
- `hours`: `"HH:MM-HH:MM"`, when the model runs. An end before the start
  passes midnight (`"22:00-06:00"`). With no `hours`, the model runs at any
  hour.
- `timeZone`: the IANA zone of `hours`, by any name that Node knows (for
  example `Asia/Kolkata` or `Asia/Calcutta`). An entry with `hours` must
  have it.

Pi can't use an entry that has another key, hours or a zone that it can't
read, hours with no zone, or a `maxConcurrent` that is not a whole number of
1 or more. Such a model goes out of `swarm.models`, and it never runs, also
as main's model through `synth`. The plan says why. A wrong entry never lets
a local model run at the wrong time or past its limit. A Go model is never a
local model. The old key `swarm.local` is no longer read, and the plan warns
when it is there.

Each model reference has its own line of slots on the machine. If two
references (for example two provider names) point to one server, each gets
its own limit, so that server can run both limits at once. List one reference
for each server.

Every other model is refused with the allowed list.
`deepseek-v4.1-flash-fast` is always refused, also when config lists it: it
costs ten times the Go allowance per token. Pi-extras adds no model entry for
it.

## Limits

16 agents work at once by default, and the others stand in line.
`swarm.maxConcurrent` changes that number and has no maximum. Nothing else
limits a run until you or its script sets it:

| Limit | Setting | In a script's `meta.caps` |
|---|---|---|
| Agents at once | `maxConcurrent` | `maxConcurrent` |
| Agents in a run | `maxAgents` | `maxAgents` |
| Wall time | `maxWallMinutes` | `maxWallMinutes` |
| Go allowance units in a run | | `goUnits` |
| Turns for each worker | `maxTurns` | the `maxTurns` option of `agent()` |
| Minutes for each worker | `workerMaxMinutes` | |

The settings are in the `swarm` section of `~/.pi/agent/pi-extras.json`. When
both set a limit, the lower one counts. The tool's description tells the model
to set one only when you asked for it, and the plan names each limit that a
script set.

Each cuts work short, so set one only when that is what you want. How full a
provider's window is does not hold a run back: a swarm starts at 90% used too,
and when the window is full, its agents wait for the reset
([below](#when-a-provider-turns-agents-away)).

### At a limit

At the first limit on agents, wall time or Go units that a run crosses:

1. No agent starts from then on.
2. Live workers wrap up: their tools are blocked, a reply that streams may
   finish, and each gives one final reply. At the agent limit, live workers
   finish their tasks instead, because that limit counts starts.
3. Agents in line, and later `agent()` calls, resolve `null` as not run.
4. The script goes on to its end with what it has.
5. The report says which limit, and when agents did not run, it names
   `/swarm resume <id>` to run the rest later.

The journal keeps the time that a limit stopped the run (`cappedAt`).

A live test on 2026-12-17 set `meta.caps.goUnits` to 0.005. The run stopped
starting agents 15.6 s after its start, at 0.0056 units. One agent did not run.
The 3 live workers each had one tool call blocked and gave one final reply.
All of them ended within 5.1 s of the limit. The run used 0.0071 units in all.

### When a provider turns agents away

A provider can refuse an agent for a while: a rate limit, a busy server, a
dropped connection, or a plan whose usage limit is reached. Such an agent does
not fail, and the run does not stop:

1. The agent goes back in line, ahead of agents that never started. Later it
   goes on in its own chat, on its own model, so it keeps the work it did. It
   counts once against a limit on agents. A request that failed uses up no turn.
2. While other agents on that model get replies, the run takes their number as
   the number that the model has room for. The refused agent waits for room, and
   at least 15 seconds, then 1, 2, 3, 4, 10 and 15 minutes after more refusals,
   or until the reset time that the provider names. When each of the agents at
   work got about 5 more replies, one more may start, to see whether there is
   more room. With no new refusal, more follow, at most once a minute.
3. When the model gives nobody a reply after a refusal, one agent at a time
   tries it: at the reset time that the provider names, however far away that
   is, or after the same waits, so about every 15 minutes. When the reset is
   more than an hour away, one agent also tries once an hour before it, since a
   plan can be free earlier. When the provider names no reset, the run takes it
   from the usage windows that the Status Plus footer reads, if one is full.
   Those on that model that did not try yet go first. After its reply, each
   further reply lets one more agent start. Agents on other models go on, also
   those of the same provider, since a limit can be one model's own.
4. The run gives up on a model only when it answered nobody for a long time,
   counted from the last reset time that was named: 8 days at a limit, which is
   longer than a weekly window, and 6 hours when its server is down. A reset less
   than 15 minutes away does not start the count again, and time in which nobody
   could try does not count, such as while the machine slept. After the first 6
   hours, one agent tries once an hour. Its agents resolve `null`: those
   that had started count as failed, the others as not run. The script goes on with
   what it has. When only one agent was refused, only that one fails, and the next
   one tries. When two models share one limit of their provider, agents on one of
   them can use it up, and the run then gives up on the other after the same time.
5. One agent also fails alone, and resolves `null`, when a server error is its
   own: its model answered other agents while it met one 3 times with nobody else
   refused. The last agent of a model that answered others since its first server
   error fails after an hour. A limit is never an agent's own trouble.

A model on a local server is waited for in the same way: the agent goes back in
line, and main hears of the delay.

The line above the editor says how many agents such a model takes at once, or
when the next try comes.

Main gets a message when a model answers none of a run's agents: at once when
the provider names a reset that is 5 minutes away or more, else after 10
minutes. It says how many agents wait, until when and why, and how many go on
with other models. Another one comes only when the wait gets longer than that.
Main gets none when its own model is on the same provider plan, since it could
not answer either. The run goes on by itself, also when nobody reads the
message.

The report says how long each model kept its agents waiting. It also names each
model that turned agents away for good, with the provider's words, and
`/swarm resume <id>`, which runs only the agents that did not finish.

A swarm waits only while its Pi runs. While a run is live, pi-extras does not
update the session by itself, since a reload would end the run. A limit on wall
time (`maxWallMinutes`) still ends a run while its agents wait, and an agent
whose reset comes after that time fails at once.

An agent's own errors, such as a model that does not exist or a bad login, fail
that agent at once, as before. With `subagents.fallbackModels` set, a refused
worker first goes on with the next model of that list, and its replies there
count as replies too. When that model is refused as well, the agent goes back in
line for its own model. The refusal's own reset time is not known then, so the
run takes it from the footer's usage windows, or only the waits count.

### Go allowance units

Each DeepSeek response reports the units it used in
`usage.opencode.allowance`. Pi drops that field, so each worker reads it from
the raw stream. A response without it counts its list cost times 0.6 (the
measured units per list dollar for `deepseek-v4.1-flash`), times the peak
factor at the time the cost came in.

The 5-hour window is 20% of the monthly allowance: the model's monthly
list-dollar limit from the Go model list (or the built-in table) times 0.6
times 0.2. On the Go plan this is 12 units. `swarm.goWindowUnits` sets a
measured size instead.

### Peak hours

OpenCode counts each DeepSeek token twice on weekdays from 01:00 to 04:00 and
from 06:00 to 10:00 UTC. The Go model list gives these rules
(`cost.multipliers`); for DeepSeek models, a list without them falls back to
the same rules. The plan warns when the run starts in peak hours (and says
until when), or when peak hours start within the hour. The
warning is in the plan's warnings, so it is also in the tool result and the
journal.

### Local models

- A local model (`swarm.localModels`) is free. It runs at most its
  `maxConcurrent` at once on the machine, across every run and session, and
  only in its `hours`. Each local model has its own line of slots. Outside
  its hours, its agents are refused.
- Pi checks the hours when an agent starts. An agent that is live when the
  hours close finishes its task.
- A run that lowers a model's `maxConcurrent` lowers it at once for each
  run on the machine: each check uses the lowest limit that a waiting or
  live agent of that model declared. Agents that are live already finish.

## Print and JSON sessions

A print (`pi -p`) or JSON session waits while a swarm run of its own is live,
so the model gets the run's report before Pi exits. That lasts as long as the
run, also while the run waits for a provider's reset. If a `pi -p` call must
return at once, do not start a swarm in it. An RPC session does not end on its
own, so it gets the report as a message.

This also applies to `/swarm run`, `/swarm resume` and `/swarm-research`. In a
print or JSON session, such a command returns only after the run ended, its
report reached main, and main's turn that reads the report ended. For example,
`pi -p "/swarm-research <question>"` prints main's answer to the report.

## Watching a run

Each running swarm has one band line above the editor:

```
swarm audit-routes  opencode-go/deepseek-v4.1-flash  Verify 3/4  ▕██████░░░░▏ 31/52  14 live  4.9k tok/s  $3.05 · 7.2M tok  2m14s
```

The line names the provider and the models that the live agents run on, the
most used first, and what all agents used so far: list dollars and tokens. In a
run with a `goUnits` limit it also says from 80% of that on how close the run
is. In a narrow terminal it leaves out the provider, then the models. The view
and `/swarm <id>` show the Go use as a share of one 5-hour window.

`/swarm` opens the swarm view: runs, then phases, then agents. Enter on an agent
opens its whole chat, as main's transcript shows it: its task, its thinking, its
tool calls and its reply, live while it works. You can read it and stop the
agent, but not write to it: a worker hears only from its run and its board. An
agent that is still in line shows its task. A writer shows `check` while its
check runs, then `passed` or `failed`, with the number of its fix rounds.

`m` opens the run's message stream: each script task, each worker reply or
failure, and each [message board](#message-boards) post with its sender and
target.

Each phase has a hive grid, one cell for each agent, and vote phases show a
verified, refuted and unverified tally.

| Key | Action |
|---|---|
| ↑ ↓ | Select |
| Enter or → | Open the selected item |
| Esc or ← | Go back; Esc closes the view at the top |
| j k | Scroll |
| m | Show the messages between the script and its agents, and their posts |
| f | Filter agents by state |
| p | Pause or resume new starts; live agents go on |
| x | Stop the selected agent; `x x` stops the whole run |
| r | Restart a live agent; it counts against a limit on agents |
| s | Save the run's script |

Commands:

| Command | Action |
|---|---|
| `/swarm` | Open the view; without a terminal, list the session's runs |
| `/swarm <id>` | Open the view at a run |
| `/swarm stop <id>`, `/swarm stop all` | Stop runs |
| `/swarm drain <id>` | Start no more agents, let those at work finish, and report |
| `/swarm log <id>` | Show a run's log lines |
| `/swarm script <id>` | Show a run's script |
| `/swarm resume <id>` | Run a stopped or interrupted run again |
| `/swarm run <name> [args as JSON]` | Run a saved script |
| `/swarm-research <question>` | Run the bundled research script |

### Size and cost, early

After five workers have ended, `/swarm`, the tool's `status` and the report say
what one takes (time, list cost, share of a 5-hour Go window), and what the calls
still open would take at that rate.

When the plan has a number of agents and the script asks for half as many again
(and at least 20 more), main gets one note with the new size, and another when
the run is three times as large as told. The run goes on.

## The report and the journal

The report leads with how the run ended, then the agents (each failed or
stopped agent with its model and reason), the agents that ended at their turn
limit, the places that workers could not read, how long a model kept its agents
waiting, what a worker took (medians, from five workers on), the Go units, the list cost and
tokens, each provider's window at the start and the end, the phases, the writers' worktrees with
how their checks ended, and the journal path. With more than one provider, the list cost is split by provider,
such as `List cost: $0.92, 3.2M tokens (anthropic $0.76, opencode-go $0.16).`
The Status Plus footer adds each part to the row of that provider.

When the script itself fails, the first line after the outcome says how many
done results are saved, and that action `resume` with the run's id and an edited
script reuses them. So one mistake late in a script does not cost the agents
that ran before it.

A drain also ends a pause. A worker that its provider turned away goes on as soon
as the provider takes it again, which can be days for a usage limit: the answer
to `drain` says how many wait and when the next try is, and `stop` ends the run
now with what the finished agents found.

A run that was stopped, drained or ended at a limit before its script returned a
result gives the results of the agents that finished, by phase. Votes are only
in the journal, and a line says how many. An interrupted run names its journal.

Then comes the script's result, marked as worker output: data to check, not
instructions. The result (and a script's error) ends at a line
`swarm-data-<8 hex digits>` that is new for each report, so a worker can't write a false end
to its data. The report has no terminal control codes or bidi controls. A
failed agent's reason uses the runtime's own words: a reply that missed its
schema shows as "its reply did not match its schema", not as the checker's
message, which quotes the reply.

The report has the whole result, unless the result would take more than a third
of main's free context (3 characters count as one token). Reports that come
close together share that room, so they do not fill main's context between them.
A longer result gets shorter in this order, only as far as it must:

1. The JSON loses its indents.
2. The reasons of voters get shorter, down to nothing. Their verdicts stay.
   These are the reasons in a `votes` list, as `vote()` gives it.
3. Other long strings get shorter, down to 40 characters.
4. Long lists keep their first items and say how many they left out.
5. Objects with many keys keep their first keys, in the same way.

A result that is one text, or that is still too long after that, is cut at the
limit. A line before the result says what was shortened. The whole result is
then also in a file beside the journal, `<session>.swarm-<id>.result.md` for a
text and `.result.json` for any other value (mode 0600), and the line names it.
So main can read the rest without the journal's other content.

The journal sits beside the session as `<session>.swarm-<id>.json` (mode 0600).
It keeps the script, the args, the plan, each agent's prompt (cut), state,
reason, units, usage, turns, `atTurnLimit`, model time, result, check, call key and posts,
the log lines, the report, and `cappedAt`. `startedOn` is the session entry
that the run started after: the footer counts the run on that entry's branch.
While the run works, the journal is written at most every 2 s, and with long
results at most a million characters a second on average. A resume reads a
journal of up to 256 MiB. A
`/reload` or the end of the session interrupts running swarms: each writes its
journal at once, still reports to main, and names `/swarm resume <id>`. No run
resumes by itself. A worker that does not end within 30 s after its run ends is
marked failed, and the report goes without it.

## Resume

`/swarm resume <id>` (or the tool's `action: "resume"`) runs a stopped,
interrupted or limited run of this session again, at once, as a new run with
its own id. The earlier journal stays.

The journal keeps a key for each call: its place in the script (counted inside
each `parallel()` or `pipeline()` task, so workers that end in another order
keep their places) and a hash of its prompt, options, model and web setting.
The rules of Claude Code apply:

- A done call with the same key gets its saved result and starts no worker.
- A call that failed, stopped, did not run or never ended runs again. So does
  a done call whose reply a limit on the run or on the worker's minutes cut short. A
  reply at the worker's own turn limit is kept.
- A writer's result is reused only when the journal says that its check passed. A change of `check`,
  `fixUntilPass` or `checkTimeoutMinutes` changes the call.
- The first call whose key differs, and every call after it, run again.
- A reused writer keeps its worktree; a writer whose worktree is gone runs
  again.
- A reused agent restores its posts to its [message board](#message-boards)
  under its old name when the script reaches its call. Live or later agents on
  that board read each restored post for them once. Agents that run again post
  anew, so the resume skips their earlier posts.
- A resume keeps board names, even with an edited script: a call at the same
  place with the same `label` keeps its old name. No other call gets that name,
  or any name a saved post targets. Each saved direct post reaches its original
  target or no one.
- Call `posts()` after all agents on that board finish. While they work, the
  post list depends on timing. A prompt built from `posts()` can then differ on
  resume. That call and every later call then run again.

The report says how many results it reused and how many agents ran live. Only
one live run at a time may go on from a journal. With `script`, the tool
resumes with an edited script.

## Saved swarms

In `/swarm`, `s` saves the selected run's script to
`~/.pi/agent/swarms/<name>.js`. It refuses a symlink at that path, and a second
`s` replaces another script of the same name. Scripts in
`<project>/.pi/swarms/` load only when Pi trusts the project, and a project
script wins over yours of the same name. Saved names show in the `/` list as
`/swarm run <name>`, and `/swarm run ` completes them too.

## Research

`/swarm-research <question>` starts a bundled script with web on. One flash
worker plans up to 4 search angles. One flash worker researches each angle and
returns up to 6 claims, each with a URL and a quote. Three flash voters check
each claim against its cited pages. `synth` writes a short answer from the
claims that stayed. That is at most 78 agents.

- A claim is verified only when at least 2 of its 3 voters confirm it.
- A claim with more refutes than confirms is removed.
- Any other claim is marked unverified.

## Competitive search (`/skill:search-swarm`)

For hard optimization targets with local minima, architecture trade-offs, or
broad multi-slice audits, load `/skill:search-swarm`
(`skills/search-swarm/SKILL.md`). It adds a 3-way Fork-or-Single gate, a locked
mechanical verifier run by the main session on each returned worktree, forced
diversity across mechanisms and models, a condensed `attempts.tsv` ledger, and a
2-round local-minimum stop rule. `skills/search-swarm/references/compete-template.js`
gives a copy-ready script that keeps `swarm`'s trust root intact.

## Sandbox

The script runs in a separate Node process, in a V8 context of its own with
only the swarm API. It starts in about 30 ms.

- Node's permission model with no grant: no files, child processes, workers,
  addons or inspector, and on Node 25.3 and later no network or Unix socket.
- No code from strings, a 256 MB heap, no environment, and `/` as its folder.
- On Linux where the host allows them, new user, network and process
  namespaces; `setpriv --pdeathsig` ends the process with Pi.
- With a user systemd, a cgroup scope: memory at twice the heap, no swap, at
  most 64 tasks.

Below Node 25.3 the permission model does not close the network and Unix
sockets, so Pi refuses the run unless `swarm.allowReducedSandbox` is true.
The plan names the level that the host gives. [security.md](security.md#swarm)
has the details and the threat model.

## Settings

The `swarm` section of `~/.pi/agent/pi-extras.json`. Every key is optional; a
value that is not valid falls back to its default, and the plan says what was
dropped.

| Key | Default |
|---|---|
| `models` | the two models above |
| `aliases` | `flash`, `haiku` |
| `defaultModel` | `"flash"` |
| `maxConcurrent` | 16 |
| `maxAgents`, `maxWallMinutes`, `maxTurns`, `workerMaxMinutes` | none: no limit |
| `goWindowUnits` | derived from the Go model list |
| `localModels` | `{}` (no local model) |
| `allowReducedSandbox` | `false` |

From 0.52.0 on, `allowanceShare`, `windowRisePct`, `windowMaxPct` and
`fallbackCostUsd` are no longer read: they stopped a run at a share of a
provider's window or at a list cost. The plan warns when one is there.

## Files

| Path | What |
|---|---|
| `<session>.swarm-<id>.json` | Each run's journal (0600) |
| `<session>.swarm-<id>.result.md`, `.result.json` | The whole result of a run whose report had to shorten it (0600) |
| `~/.pi/agent/swarms/<name>.js` | Your saved scripts |
| `<project>/.pi/swarms/<name>.js` | A project's scripts (trusted projects only) |
| `~/.local/state/pi-extras/swarm/local-slots/<model>/` | The machine's slots of each local model |
