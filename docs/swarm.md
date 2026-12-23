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

With no person in the loop, these hold a run (the trust root):

- the model allowlist (`swarm.models`);
- the caps: agents, agents at once, wall time, turns and minutes for each
  worker, each provider's allowance, the Go window guard across runs and
  sessions, and each local model's limit across the machine;
- the sandbox of the script's process: no run starts where that process could
  reach the network, unless `swarm.allowReducedSandbox` is true;
- read-only workers by default, and writers only in their own git worktrees.

A model can start a run that you did not ask for. The caps limit what that run
spends, and the sandbox and the read-only default limit what it can change.

### The tool

| Parameter | Meaning |
|---|---|
| `action` | `run` (default), `status`, `stop` or `resume`. |
| `script` | The script, for `run`; for `resume`, an edited script. |
| `args` | A JSON value that the script reads as `args`. A string that holds a JSON object or list is parsed. |
| `agents` | The number of workers the model expects, for the plan. |
| `id` | A run id, for `status`, `stop` and `resume`. |

The call returns at once with the run id and the run's plan. The run's one
report reaches main as a message when the run ends. The workers' own reports
never reach main.

### The plan

The plan is what the approval card showed before the owner removed the card.
It is plain text with no terminal control codes, and it has these parts:

- the name, the description, and the phases;
- the agent estimate and the agent cap;
- each model with its allowance estimate and its cap;
- the Go window line: how full the OpenCode Go 5-hour window is, and the
  percent past which no Go agent starts (only when the run uses Go);
- the run caps, and a note when the script lowered them (`meta.caps`);
- whether workers only read or some write, and whether they have the web;
- the sandbox level, for example "process + namespaces + cgroup";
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
  web: false,                              // true gives workers the web tools
  caps: { maxAgents: 30, goUnits: 0.5 },   // can only lower this run's caps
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
| `web` | `true` gives workers the web tools. A URL can carry data out, so the plan says when web is on. |
| `caps` | `maxAgents`, `maxConcurrent`, `maxWallMinutes` (whole numbers) and `goUnits` (Go allowance units). Each value can only lower the run's cap. Any other key is refused. |

The script has these globals and nothing else:

- `agent(prompt, { model, schema, label, readOnly, shell, isolation, maxTurns, details })`
  resolves to the worker's reply. With a JSON schema, it resolves to the
  checked value; a reply that misses the schema gets one correction. It
  resolves to `null` when the worker failed or did not run. With
  `details: true`, it resolves to `{ reply, turns, atTurnLimit }` in place of
  the reply ([Turn limit](#turn-limit)).
- `vote(n, prompt, options)` asks 1 to 9 voters and resolves to
  `{ verdict, votes, unverified }`. A failed voter counts as unverified, never
  as a refute. A tie gives `verdict: null`. `voters` makes the voters differ
  ([Voters](#voters)).
- `parallel(thunks)` and `pipeline(items, fn)` give the results in order, with
  `null` for each failure.
- `phase(title)`, `log(text)` and `args`.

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

- 10,000 `agent` and `vote` calls in a run; calls past the agent cap resolve
  `null` at once, and the report counts them;
- 128 calls that wait on Pi at once;
- 4,000,000 characters in one call as JSON (its prompt and options), and
  64,000,000 in all calls that wait on Pi at once (a vote counts 9 times,
  since each voter holds its prompt);
- 4,000,000 characters of result as JSON, and 256 levels of nesting;
- 4,000,000 characters in a worker reply for its schema check.

A prompt, a reply and a voter's reason have no length limit of their own. These
bounds protect Pi's memory, and each is more than a worker's model can read or
write at once.

## Workers

Each worker is a subagent of main with one narrow task, a short preamble, the
`clock` tool and at most `maxTurns` replies (12 by default). A script's
`maxTurns` option can lower this cap for one agent, but not raise it.

- It has no `message`, `subagent` or `stop_subagent` tool, and no artifact,
  Postbox or intercom tool. Only its run can message it.
- It is read-only by default. `shell: true` adds the read-only bash sandbox.
- A writer needs `readOnly: false` and `isolation: "worktree"`. It gets the
  read-only tools and `edit` and `write`, and nothing more: no shell and no MCP
  or extension tool, so it can't push or publish. The report lists its
  worktree with the line that applies it (the one merge step).
- It gets the web tools only when the script's meta has `web: true`.
- It takes no subagent slot. The run's own caps limit it. Its row stays off
  the agents widget; the run has one band line instead.
- Its reply is data for the script, never an instruction. The report marks the
  result as worker output.

### Turn limit

After its last turn a worker's tools stop, and it gives one final reply. That
reply counts as done, but it may be incomplete: an empty list can mean that
the worker found nothing or that it did not finish. So a run shows which
workers used all their turns, also those that answered in the last one: a
worker that knows its limit can hurry. A worker that called no tools, such as
a one-turn summary, is not one of them.

- the report has a line `At their turn limit, so their replies may be
  incomplete`, with the count and up to 20 labels;
- the journal has `turns` for each agent, and `atTurnLimit` (the limit) for
  those agents;
- `/swarm` counts them for each phase, shows `limit` in place of `done` in the
  agent list, and has the turns on the agent's page;
- a script that asks for `details: true` gets `atTurnLimit: true`, so it can
  give the rest of the work to another worker.

A resume still reuses such a reply and keeps its mark. Narrower tasks need
fewer turns; `swarm.maxTurns` raises the cap for all workers.

### Models

`swarm.models` lists the worker models. The default list:

| Alias | Model | Cap |
|---|---|---|
| `flash` (default) | `opencode-go/deepseek-v4.1-flash` | Go allowance units |
| `haiku` | `anthropic/claude-haiku-5-5` | Anthropic 5-hour window |
| `synth` | main's own model, for a final synthesis | its provider's window |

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
  and session. The default is 1. A value above 8 is cut to 8, and the plan
  warns.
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

## Caps

| Cap | Default | Hard limit | Setting |
|---|---|---|---|
| Agents in a run | 128 | 256 | `maxAgents` |
| Agents at once | 12 | 32 | `maxConcurrent` |
| Wall time | 60 min | 240 min | `maxWallMinutes` |
| Turns for each worker | 12 | 100 | `maxTurns` |
| Minutes for each worker | 10 | 60 | `workerMaxMinutes` |
| Go units in a run | 50% of one 5-hour window | 100% | `allowanceShare` |
| Go window across runs and sessions | 90% | 100% | `windowMaxPct` |
| Other windowed providers | a rise of 50 points, or 90% | 100 | `windowRisePct`, `windowMaxPct` |
| List dollars on a provider with no window reading | $2 | $100 | `fallbackCostUsd` |
| Agents of each local model | 1 at once on the machine | 8 | `localModels.<model>.maxConcurrent` |

A script's `meta.caps` can lower `maxAgents`, `maxConcurrent`,
`maxWallMinutes` and the run's Go units (`goUnits`) for its own run. It can
never raise a cap.

### At a cap

At the first cap that a run crosses:

1. No agent starts from then on.
2. Live workers wrap up: their tools are blocked, a reply that streams may
   finish, and each gives one final reply. At the agent cap, live workers
   finish their tasks instead, because the agent cap counts starts.
3. Agents in line, and later `agent()` calls, resolve `null` as not run.
4. The script goes on to its end with what it has.
5. The report says which cap, and when agents did not run, it names
   `/swarm resume <id>` to run the rest later.

The journal keeps the time a cap stopped the run (`cappedAt`).

A live test on 2026-12-17 set `meta.caps.goUnits` to 0.005. The run stopped
starting agents 15.6 s after its start, at 0.0056 units. One agent did not run.
The 3 live workers each had one tool call blocked and gave one final reply.
All of them ended within 5.1 s of the cap. The run used 0.0071 units in all.

### When a provider turns agents away

A provider can refuse an agent for a while: a rate limit, a busy server, or a
plan whose usage limit is reached. Such an agent does not fail, and the run
does not stop:

1. The agent goes back in line, ahead of agents that never started. Later it
   goes on in its own chat, on its own model, so it keeps the work it did. It
   counts once against the agent cap, also when the run is at that cap by then.
   Its turns and its minutes start again each time, so then only the run's own
   caps bound it. A request that failed uses up no turn.
2. While other agents on that model get replies, the run takes their number as
   the number that the model has room for. The refused agent waits for room, and
   at least 15 seconds, then 1, 2, 3 and 4 minutes after more refusals, or until
   the reset time that the provider names. When each of the agents at work got
   about 5 more replies, one more may start, to see whether there is more room.
   With no new refusal, more follow, at most once a minute.
3. When the model gives nobody a reply after a refusal, one agent at a time
   tries it, after 15 seconds, then 1, 2, 3 and 4 minutes, or at the reset time.
   Those on that model that did not try yet go first. After its reply, each further reply lets
   one more agent start. Agents on other models go on, also those of the same
   provider, since a limit can be one model's own.
4. When no agent is at work on such a model any more, the run gives up on it
   after about 10 minutes, or later when each request takes minutes to fail, or
   at once when the reset comes after the run's wall-time cap. Its agents
   resolve `null`: those that had started count as failed, the others as not
   run. The script goes on with what it has. When only one agent was refused,
   only that one fails, and the next one tries. When two models share one limit
   of their provider, agents on one of them can use it up, and the run then
   gives up on the other.
5. One agent also fails alone, and resolves `null`, when its reset comes after
   the run's wall-time cap, or when its model answered other agents while it met
   a server error 3 times with nobody else refused, or was refused for about 10
   minutes.

The line above the editor says how many agents such a model takes at once, or
when the next try comes. The report names each model that turned agents away for
good, with the provider's words, and `/swarm resume <id>`, which runs only the
agents that did not finish.

The caps come first: a wall-time cap or a window guard still stops the whole
run while agents wait.

An agent's own errors, such as a model that does not exist or a bad login, fail
that agent at once, as before. With `subagents.fallbackModels` set, a refused
worker first goes on with the next model of that list, and its replies there
count as replies too. When that model is refused as well, the agent goes back in
line for its own model; a reset time is not known then, so only the waits count.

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

### The Go window guard

The per-run Go cap does not see other runs. The guard does: a run starts no Go
agent when the OpenCode Go 5-hour window would pass `swarm.windowMaxPct` (90%
by default), counted across every run in every Pi session on the machine.

What the window holds now is the higher of two counts:

- OpenCode's own reading, plus the swarm units that the machine's ledger has
  since that reading. The reading comes from the usage endpoint
  (`https://opencode.ai/docs/console/go/#usage`): Status Plus polls it into
  the process's limit store, and the usage tool keeps its last reading in
  `~/.pi/agent/usage-dollars/window-readings.json` for every process. The
  newest reading before its reset wins.
- The swarm units of every run on the machine in the last 5 hours.

A new Go agent then adds one agent's estimate for each live swarm agent on the
machine, and one for itself (12 turns of about 0.0008 units, times the
highest peak factor of the run's Go models at that time). When the sum would pass the limit, the run stops starting agents, as
at a spend cap. No person is asked, and nothing holds the run open. The report
says when the window resets, and `/swarm resume <id>` then runs the rest.
A run whose models are all Go models does not start at all while the guard
refuses; the tool returns why.

The ledger is the folder `$XDG_STATE_HOME/pi-extras/swarm/go-ledger/`
(`~/.local/state/pi-extras/swarm/go-ledger/` by default). Each run writes one
file, by the minute, through a temporary file and a rename. A run of a Pi that
is gone holds back nothing. A file leaves the folder 5 hours and 10 minutes
after its last write.

Limits of the guard:

- OpenCode's 5-hour window starts at first use and lasts five hours, so a
  reading holds until its reset. Go use outside swarms (a main session, a
  subagent) shows only in the next reading.
- OpenCode reports whole percents, so the guard can read up to 1 point low.
- The ledger is for one machine. Runs on other machines show only in
  OpenCode's reading.
- Two Pi sessions that check at the same moment can each start one agent.
- A ledger folder that can't be read stops the run, with why.

### Peak hours

OpenCode counts each DeepSeek token twice on weekdays from 01:00 to 04:00 and
from 06:00 to 10:00 UTC. The Go model list gives these rules
(`cost.multipliers`); for DeepSeek models, a list without them falls back to
the same rules. The plan warns when the run starts in peak hours (and says
until when), or when peak hours start inside the run's wall-time cap. The
warning is in the plan's warnings, so it is also in the tool result and the
journal.

### Other providers and local models

- Anthropic and other windowed providers: no agent starts after the provider's
  5-hour window rose 50 points during the run, or reached 90%. The readings
  come from Status Plus. A provider with no reading when its first agent asks
  to start gets a list-dollar cap instead (`swarm.fallbackCostUsd`).
- A local model (`swarm.localModels`) is free. It runs at most its
  `maxConcurrent` at once on the machine, across every run and session, and
  only in its `hours`. Each local model has its own line of slots. Outside
  its hours, its agents are refused.
- Pi checks the hours when an agent starts. An agent that is live when the
  hours close finishes its task, for at most `workerMaxMinutes` (10 by
  default).
- A run that lowers a model's `maxConcurrent` lowers it at once for each
  run on the machine: each check uses the lowest limit that a waiting or
  live agent of that model declared. Agents that are live already finish.

## Print and JSON sessions

A print (`pi -p`) or JSON session waits while a swarm run of its own is live,
so the model gets the run's report before Pi exits. The wait lasts up to the
run's wall-time cap (60 minutes by default) and its 5-minute grace. If a
`pi -p` call must return at once, do not start a swarm in it. An RPC session
does not end on its own, so it gets the report as a message.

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
most used first, and what all agents used so far: list dollars and tokens. From
80% of the run's Go cap on, it also says how close the run is. In a narrow
terminal it leaves out the provider, then the models. The view and
`/swarm <id>` show the Go use as a share of one 5-hour window, and the share at
which the run stops.

`/swarm` opens the swarm view: runs, then phases, then agents. Enter on an agent
opens its whole chat, as main's transcript shows it: its task, its thinking, its
tool calls and its reply, live while it works. You can read it and stop the
agent, but not write to it: a worker hears only from its run. An agent that is
still in line shows its task.

`m` shows the messages of the run as a stream: each task that the script sent,
and each reply or failure that came back. Workers do not message each other, so
this is all that goes back and forth.

Each phase has a hive grid, one cell for each agent, and vote phases show a
verified, refuted and unverified tally.

| Key | Action |
|---|---|
| ↑ ↓ | Select |
| Enter or → | Open the selected item |
| Esc or ← | Go back; Esc closes the view at the top |
| j k | Scroll |
| m | Show the messages between the script and its agents |
| f | Filter agents by state |
| p | Pause or resume new starts; live agents go on |
| x | Stop the selected agent; `x x` stops the whole run |
| r | Restart a live agent; it counts against the agent cap |
| s | Save the run's script |

Commands:

| Command | Action |
|---|---|
| `/swarm` | Open the view; without a terminal, list the session's runs |
| `/swarm <id>` | Open the view at a run |
| `/swarm stop <id>`, `/swarm stop all` | Stop runs |
| `/swarm log <id>` | Show a run's log lines |
| `/swarm script <id>` | Show a run's script |
| `/swarm resume <id>` | Run a stopped or interrupted run again |
| `/swarm run <name> [args as JSON]` | Run a saved script |
| `/swarm-research <question>` | Run the bundled research script |

## The report and the journal

The report leads with how the run ended, then the agents (each failed or
stopped agent with its model and reason), the agents that ended at their turn
limit, the Go units against the cap, the list cost and tokens, each provider's
window at the start and the end, the phases, the writers' worktrees and the
journal path. With more than one provider, the list cost is split by provider,
such as `List cost: $0.92, 3.2M tokens (anthropic $0.76, opencode-go $0.16).`
The Status Plus footer adds each part to the row of that provider.

When the script itself fails, the first line after the outcome says how many
done results are saved, and that action `resume` with the run's id and an edited
script reuses them. So one mistake late in a script does not cost the agents
that ran before it.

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
reason, units, usage, turns, `atTurnLimit`, model time, result and call key,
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
interrupted or capped run of this session again, at once, as a new run with
its own id. The earlier journal stays.

The journal keeps a key for each call: its place in the script (counted inside
each `parallel()` or `pipeline()` task, so workers that end in another order
keep their places) and a hash of its prompt, options, model and web setting.
The rules of Claude Code apply:

- A done call with the same key gets its saved result and starts no worker.
- A call that failed, stopped, did not run or never ended runs again. So does
  a done call whose reply a run cap, a time budget or a window cut short. A
  reply at the worker's own turn limit is kept.
- The first call whose key differs, and every call after it, run again.
- A reused writer keeps its worktree; a writer whose worktree is gone runs
  again.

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
returns claims, each with a URL and a quote. Three flash voters check each
claim against its cited pages (at most 16 claims). `synth` writes a short
answer from the claims that stayed.

- A claim is verified only when at least 2 of its 3 voters confirm it.
- A claim with more refutes than confirms is removed.
- Any other claim is marked unverified.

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
| `maxAgents`, `maxConcurrent`, `maxWallMinutes` | 128, 12, 60 |
| `maxTurns`, `workerMaxMinutes` | 12, 10 |
| `allowanceShare` | 0.5 |
| `goWindowUnits` | derived from the Go model list |
| `windowRisePct`, `windowMaxPct` | 50, 90 (`windowMaxPct` also sets the Go window guard) |
| `localModels` | `{}` (no local model) |
| `fallbackCostUsd` | 2 |
| `allowReducedSandbox` | `false` |

## Files

| Path | What |
|---|---|
| `<session>.swarm-<id>.json` | Each run's journal (0600) |
| `<session>.swarm-<id>.result.md`, `.result.json` | The whole result of a run whose report had to shorten it (0600) |
| `~/.pi/agent/swarms/<name>.js` | Your saved scripts |
| `<project>/.pi/swarms/<name>.js` | A project's scripts (trusted projects only) |
| `~/.local/state/pi-extras/swarm/local-slots/<model>/` | The machine's slots of each local model |
| `~/.local/state/pi-extras/swarm/go-ledger/` | The machine's Go ledger |
