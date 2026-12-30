# Security and privacy

Pi extensions run with the same filesystem, process and network permissions as
Pi. Review the source before installing. This package adds no telemetry uploader,
remote management service or credential provisioning. It does not update
itself unless you turn on [Auto-update](#auto-update). The Pull Link media
tools also update themselves; see [Pull Link](#pull-link). The Pull Link media tools install on the first video
link. Voice installs at your first dictation or `/voice setup`.

Saves to `pi-extras.json` keep the file's permissions and write through a
symbolic link to its target. A new `pi-extras.json` gets mode `0600`. A save
never writes over a file that does not parse, so a typo cannot erase the
other settings. Voice's `settings.json` follows the same rules. The Pull Link
media `state.json` is a cache of what is installed, not a settings file. The
tool moves a broken one to `state.json.corrupt-<time>`, logs it in
`provision.log`, and writes a new one after the next install.

## Status Plus

The footer reads the active session branch and linked local subagent evidence to
compute totals. Missing evidence remains missing; optional subagent and mesh
extensions are not required. It does not upload those transcripts.

Anthropic and Codex plan limits come only from the rate-limit headers of real
replies (`anthropic-ratelimit-unified-*`, `x-codex-*`). Status Plus sends no
request of its own for them, does not call their undocumented usage endpoints
(`api.anthropic.com/api/oauth/usage`, `chatgpt.com/backend-api/wham/usage`),
and reads no other app's login: not Claude Code's `.credentials.json`, not a
token from Pi's `auth.json`.

Provider-limit polling can send authenticated requests to:

- a quota route derived from your configured Anthropic-compatible proxy URL
  (for example Meridian's `/v1/usage/quota`), only when the `anthropic`
  provider's base URL is such a proxy.
- `opencode.ai` for OpenCode Go usage, and (without credentials, at most once
  a day) its public model list for the plan's caps.
- `openrouter.ai` for remaining credits.
- `api.fireworks.ai` for Fireworks Nexus usage, with your `fireworks` key from
  Pi's model registry. Status Plus calls `/verifyApiKey`. If the response has no
  user ID header, it matches the developer email to the user list in memory.
  It then reads the seat's `nexusPlanUsage`. Identities stay in memory only.
  Status Plus shares only the limit readings and poll schedule.

Antigravity limits come from a local file, `~/.local/state/agy-quota/latest.json`,
that a separate poller writes. Status Plus only reads it: no request and no credential.

Set `STATUS_PLUS_POLL_LIMITS=0` to disable polling. `PI_OFFLINE` also disables it;
recorded usage and response-header limits remain available. As in Pi, only
`PI_OFFLINE=1`, `true` or `yes` turns offline mode on.

Status Plus saves the newest poll result for each provider family in
`status-plus-limits/<family>.json` in the Pi agent directory, with mode
`0600`: window percentages, reset times, a budget or credit balance, and when
the last poll was tried. The Pi processes that share the agent directory read
it, so they poll each provider family one time between them. For the Anthropic
and Codex families the file holds the newest reply-header reading of any of
those processes instead. It holds no credentials.

The limit history keeps the window percentages and reset times of the last 400
to 430 days in `~/.local/state/pi-extras/limit-history.jsonl`, with
`limit-history.state.json` beside it, both with mode `0600`. It holds provider
and window names, percentages and times, and nothing sends it anywhere. With
another `PI_CODING_AGENT_DIR`, both files are in that folder.

Polls use your existing provider authentication through Pi's model registry.
To tell a Sign in with ChatGPT login from an `openai` API key, Status Plus
reads the login type from Pi's `auth.json`; it sends no token from that file.
Polls follow no redirect, so a key goes only to the address that this page
names, and they stop at an answer larger than 2 MiB.
Provider endpoints are not guaranteed stable. Missing credentials, unavailable
quotas and provider errors should not prevent Pi from running.

If the footer cannot draw a frame, it shows one short line in its place.
The error name and message go to `status-plus.log` in the Pi agent directory.
A proxy's approximate reading can differ by 20 points or more from the last
usage-endpoint reading, more than normal use explains. Then that log also gets
both readings. The line has limit percentages, reset times, ages and the
proxy's status, and no credentials.

This log and the others that `lib/operational-log.ts` writes share their rules.
Each file has mode `0600`. An error message goes in as one line of at most 1,000
characters, and text that looks like a credential becomes `***`. That test uses
known shapes and the values of environment variables with a secret-like name, so
a credential of another form can pass. At 1 MiB a log moves to `<name>.1`, in
place of the older copy. A log that is a symbolic link is not moved.

Cost totals are recorded usage or catalog estimates, not authoritative invoices.
TTFT and throughput describe observed request timing, not server-only decoding.
Do not share diagnostic files without reviewing them for personal paths and data.

## Tab Status

Tab Status sends state, theme colors, tool names, dialog titles and the first
line of a failed-turn error to the terminal through OSC sequences. Idle says
`Done` by default. `tabStatus.detail: "reply"` opts in to sending the first 80
characters of the latest assistant reply, including replies restored from
history. Control, bidi and invisible formatting characters are stripped, but
ordinary text can still contain sensitive information. iTerm2 surfaces these
details in its tabs, Session Status tool, Cockpit and status-change alerts.
This adds no network request or transcript log. Disable it with
`tabStatus.enabled: false` if that terminal-facing metadata is unsuitable.

In Rex, Tab Status also writes OSC 7501 records: the phase of the turn, a line
that a form waits for your answer, and the names and states of live subagents
and the titles and states of live shell jobs. It never sends a subagent's
task, a job's command, a prompt or a reply. Text goes through the same
character stripping and through the credential redaction of the logs
(`lib/secret-redact.ts`). The Rex server keeps the records and shows them in
every Rex app that can see the session, on other devices too. Turn them off
with `tabStatus.programStatus: false`.

## Rex Open

In a Rex pane, `/open` and a click on a link run `rex open <link>` with an
argument array and no shell, in `/`. Only an `http` or `https` link of plain
URL characters goes, in its parsed ASCII form, so a file path, an option or a
`javascript:` link never reaches rex. The link opens on the device that shows
the pane. Nothing opens without the command or a click.

## Usage Guard

Usage Guard reads the snapshots Status Plus polls. Two `usage` tool options
ask Status Plus to poll: `refresh` polls again, and `all` polls each scoped
model's provider that has no snapshot yet. The same `STATUS_PLUS_POLL_LIMITS`
and `PI_OFFLINE` switches apply to these polls. For the Anthropic and Codex
families neither option sends a request: they read the last shared reply-header
reading.

For dollar figures, a `usage` call and `/usage` can send two more requests:

- With `usageDollars.tokenfold` set, it reads the key file and sends the key
  in an `x-api-key` header to `GET <url>/api/ha`. The URL must use `https`, or
  `http` to this machine only.
- When Status Plus has polled OpenRouter credits, it sends Pi's OpenRouter API
  key to `https://openrouter.ai/api/v1/key`.

Both requests refuse redirects and answers larger than 2 MiB, and stop after 3
seconds. The key file must be a regular file, not a link. `PI_OFFLINE=1`,
`true` or `yes` stops both. The answers stay in memory for one minute. The
report's notes never contain a key, the Tokenfold URL or a response body.

Dollar figures also read the Pi session files under
`PI_CODING_AGENT_DIR/sessions` that changed in the last 8 days, subagent
sessions included. They use only the recorded cost, provider, model, time and
ID of each reply, summary and usage entry, and the model changes.

Usage Guard writes these files:

- The `usageGuard` section of `pi-extras.json` in the Pi agent directory,
  through `/usage warnings on|off`.
- Custom entries in the current session file: fired warning keys and the
  session budget.
- `meter-day.json`, `window-readings.json` and `window-sizes-v2.json` in
  `PI_CODING_AGENT_DIR/usage-dollars/`, with mode `0600`, and a `.lock` file
  beside each one while it changes it. They hold dollar amounts, percentages
  and times. Each Status Plus poll can change the first two, not only a
  `usage` call.
- Error lines in `usage-guard.log` in the Pi agent directory.

Warnings and `/usage` snapshots are injected into the model's context as
ordinary messages. So they are sent to your provider with the next request,
like any other conversation text. They contain window labels, percentages,
reset times and, in snapshots, dollar figures. They contain no credentials.
Idle polls update proximity but do not persist a fired warning or queue instructions
for a future model. Delivery checks the active provider/model family at the shared
request-context boundary, including automated wakeups and queued follow-ups. New
notices enter that request immediately and are persisted/displayed at Pi's safe
turn boundary without steering or starting an extra request. The context projection also omits automatic notices
that no longer govern the selected model or whose window has since reset,
including older queued notices, while
preserving raw session history and explicit requested usage snapshots.

## Cache Compaction

**In memory only.** The extension keeps a copy of the session's most recent
request: its transcript and its non-conversation provider fields (system
prompt, tools, reasoning settings and so on). Like Pi's own in-memory context,
this can include private tool output. It is never written to disk or logged.
It also keeps that request's routing headers, minus any whose name looks like
a credential (containing auth, cookie, token, key, secret, credential or
signature). That filter goes by header name only, so it can't guarantee the
remaining values hold nothing sensitive. The copy is replaced on every request
and cleared on compaction, session start, shutdown and reload, tree
navigation, and model or thinking-level changes.

**What it sends.** The summary request goes to the same model and endpoint,
with the same session ID, and Pi resolves its authentication as usual. It
contains the copied request, the replies and tool results since, and the
summary instruction. Tool declarations are kept so the cache matches, but the
instruction forbids tool use, and a reply that calls a tool is discarded
without running it. The extension reads no credential files, changes no
ordinary request, and adds no network destination, telemetry, timer or disk
cache.

**Background summary.** Off by default (`cacheCompaction.background`). When
on, the same summary request goes out earlier, while the session continues:
after a reply that puts the context at `backgroundPercent` of Pi's trigger.
It contains the copied request and the summary instruction. The summary stays
in memory until Pi's trigger and is never written to disk before Pi saves the
compaction. Model changes, tree navigation, compaction, session start and
shutdown stop and discard it. For Meridian only, the request's
`x-session-affinity` header is the session ID plus `:background`, so that
Meridian does not hold the main turn behind it. No other header or payload
field changes. Chat-completions models on a local engine get no background
request.

**What it saves.** Pi saves the summary, file lists and usage, plus
`details.cachePrefix: true` on prefix-sharing success. The compaction band's
custom session entry also records the chosen path and fallback category when
Tool Display is loaded.

Each decision appends one JSON line to `cache-compaction.log` in the Pi agent
directory. It records time, session ID, provider/model, Pi's compaction reason,
the chosen path, a fixed fallback category and token estimates. Attempted
prefix-sharing responses also record stop reason and input, cache-read,
cache-write and output usage. Unknown estimates are `null`. The file is created
with mode `0600`. Log writes are best effort and never block compaction on an
unwritable file. The log has no message content, summaries, headers, payloads
or provider error text. It is local and is not uploaded. At 1 MiB it moves to
`cache-compaction.log.1`, in place of the older copy. Remove both when you no
longer need the diagnostic history.

**Limits.** Cache hits and expiry can't be guaranteed. Anything uncertain uses
Pi's own compaction. A failed attempt is billed by the provider but not
counted in the session's totals. The same applies to a background summary that
Pi does not use. Turn it off with
`cacheCompaction.enabled: false`. This also turns it off in children, which
always load it even when the parent excludes the extension through a package
filter or loads only `subagents.ts` with `-e`.

## Rate-limit Recovery

Detection reads finalized assistant errors, not credentials. Only structured
rate-limit types are recognized; numeric `retry_after` values are seconds.
Provider prose is not executed, injected, logged or repeated in the normalized
warning. Warnings expose only provider/model identity and reset estimates.

Native Anthropic/OpenAI HTTP adapters also receive a request-local fetch guard.
It inspects only bounded JSON 429 bodies (32 KiB, 500 ms, cancellable), never
changes global fetch or persisted provider settings, and prevents hidden client
retries before finalization. SDK responses retain their body/status with a local
non-retry header. Codex receives only validated type/timing in a structured
exception, not provider prose. Ownership-safe registration preserves dynamic
model configuration and foreign partial updates; shutdown releases the guard.
Unsupported adapters and unrecognized bodies pass through unchanged. Legacy
custom providers keep a fixed API selector so concurrent children cannot
retarget or bypass another extension's stream. Other APIs of that legacy
provider retain their own transport retries, with an internal unsupported-path
warning. Detection still handles recognized finalized errors. Reset timing
requires structured numeric fields; response headers alone are not guessed.

The same fetch guard watches Anthropic subscription streams: only
`anthropic-messages` requests to `api.anthropic.com` Messages with bearer auth
and no API key. It reads SSE event names until the first non-ping event and
passes every byte through unchanged. If only pings arrive for
`anthropicFirstEventSeconds` after the headers, it cancels that response and
fails the turn with a fixed timeout message, which Pi's own retry policy (its
attempt limit and backoff) retries. Credentials are checked for presence only,
never read or logged. After the first event, and for every other request, Pi's
stream handling is unchanged.

Automatic waiting is off by default and limited to interactive main sessions.
It uses cancellable in-process timers, not background shell processes or a
persistent service. The wait budget is at most five hours total per user-started
run, margins included. Reload, replacement and shutdown cancel; no saved timer
is restarted. Clock rollback never refunds an already completed timer; its
resume notice labels elapsed time as a lower bound. Native pi-extras children always load a quota guard that never
hibernates and fail fast on quotas, regardless of inherited settings. Other
noninteractive sessions also never auto-wait for quotas.

Short rate limits (OpenRouter upstream limits and other 429 or rate-limit
errors without a structured reset, excluding quota, billing and usage-limit
wording) use a separate bounded backoff in every session, children included:
jittered 5 to 60 s waits, at most `transientMaxWaitSeconds` (default 180, at
most 900) per streak of consecutive limits. The fetch guard reads only a 429's
`Retry-After`/`Retry-After-Ms` header and hands the number, as a minimum wait,
to the next decision in the same run within 30 s; parallel sessions never see
each other's hints. For a quota error it only tells a subagent when the plan
resets, if the error's body does not. No body or
credential is read for this. The
replacement error names the provider and model, never provider prose, and uses
Pi's non-transient class so Pi's own retry does not also run. Waits are
cancellable in-process timers; the failed attempt is omitted from the retried
context. No extra requests are made beyond the retried one, except for a
local provider: there a connection failure waits with no limit, and the wait
sends `GET <baseUrl>/models` to that provider's own server every 10 s, with no
custom header and no credential (the URL loses any userinfo and query), a 5 s
timeout, and no redirect. Only interactive main sessions, and subagents with no
`subagents.fallbackModels` that are no swarm workers, wait with no limit; a swarm
run waits for its workers itself. A provider is local only when its
model costs 0 and its host is a private address or name, or when the owner names
it in `localProviders`.

Meridian, a local Claude Code proxy, can fail a turn with "Claude Code returned
an error result: Reached maximum number of turns". The same backoff then sends
the turn again after 2, 5 and 10 s, at most 3 times. Other API errors are not
matched. `transientMaxWaitSeconds` does not apply, because Pi never retries this
error. A turn whose tool calls ran is never sent again, so no tool runs twice;
Pi runs no tool call of a failed reply. The replacement error names no model,
so Pi's retry, which reads status codes such as 520 in any text, does not also
run.

The `rateLimitRecovery` section of `pi-extras.json` stores policy. Pause metadata
and the resumed timing message are written to the current session. That message
enters model context before the resumed request and contains elapsed wall time,
UTC timestamps and model identities, not the raw error body. The failed assistant
stays in raw history as a normalized error and is omitted from the retried model
projection so partial tool calls cannot be replayed. Recognized quota failures
use Pi's non-transient classification to prevent two retry owners; ordinary
transient errors are unchanged. A local `rate-limit-recovery.log` in the agent
directory records only internal failure categories, never provider payloads.
There are no extra quota polls or authenticated recovery requests beyond the
resumed model request. Reset estimates are not guarantees of renewed quota.

## Kagi

Credentials are read locally when a search is requested. Session links are parsed
locally, not fetched. The session cookie is sent only to approved HTTPS Kagi
search URLs; redirect destinations are restricted. No login UI or challenge
bypass is provided. Neither tokens nor raw authenticated pages belong in bug
reports. Tests use synthetic HTML and token values.

A token file should be readable only by its owner. It must be a regular file, not
a link. The extension does not change
permissions, rotate credentials, or copy them elsewhere. `KAGI_TOKEN_FILE` is a
path, never the token value. The files with which the agents of the machine take
turns (`~/.local/state/pi-extras/kagi/`) hold turn numbers and, after a refusal,
its reason, its end and 12 hex digits of a hash of the token; no query, no result
and no token. Search queries are sent to Kagi and search results
enter your model context when you invoke the tool. Search results can contain
malicious instructions; they are evidence, not instructions to execute.

## Gov Search

`gov_search` sends the query and filters to `api.firecrawl.dev` only when the
agent calls it. It is on by default; `govSearch.enabled: false` in
`pi-extras.json`, or `pi config`, turns it off. It reads the key (`FIRECRAWL_API_KEY`, else the file
`~/.secrets/firecrawl_api_key` or the path in `FIRECRAWL_API_KEY_FILE`) at each
search and sends it only in the `Authorization` header. The key is removed from
every error text, also when the API repeats it, and never goes to `details` or
a log. A key with spaces or control characters is refused before a request.
The key file must be a regular file, not a link, and should be readable only by
its owner. The tool does not check or change its permissions, as with the Kagi
token file.

With a proxy set (`PI_GOV_SEARCH_PROXY` or `govSearch.proxy`), the search fails
closed: a proxy URL that is not correct, a settings file that does not parse,
or a proxy that is down or refuses stops the search, and no direct request
goes out. Only loopback, private and Tailscale addresses are allowed as the
proxy, and the URL must not hold credentials. TLS runs end to end inside the
tunnel. The proxy sees the host name, not the query or the key. Results enter
the model context as untrusted text; they can contain malicious instructions.

## Session Log

`session_log` is off until `sessionLog.enabled` is `true`. From its first call it
keeps an index of your sessions in `~/.cache/pi-extras/session-log/`
(`$XDG_CACHE_HOME/pi-extras/session-log/` when that is set), one file for each Pi
agent folder, and one for each project with its own `sessionDir` setting. The folder has mode `0700` and the files have mode `0600`.

The index holds, in clear text, what you and your agents wrote in all sessions,
the messages that extensions put into a chat, and the time, the name, the working
folder and the file of each session. A password that you typed in a message is in
it, as it is in the session file. Tool output, tool calls and thinking are not.
Sessions of the folders in `sessionLog.exclude` have no text in it, and neither do
their subagents and forks. Their id, working folder, file name and the path of a fork's origin are kept, so that
they are not read again, and the agent can read those with SQL. A fork is searched
when the file of the session that it came from is gone and did not lie in an
excluded folder, since nothing tells then that it was private.

- Nothing goes over the network. But the rows of a query go into the context, so
  the provider of that session's model gets them, also when they come from a
  session with another provider or a local model. Use `exclude` for such work.
- When you delete, change or exclude a session, no call of the tool answers from
  the old text any more. Its bytes leave the file later: the next call takes the
  messages out, and a step in the background then overwrites their words. Before
  that call, the old text is still in the file. The index keeps a mark until the
  step has ended, so it goes on after an end of Pi, and `/session-log` says that
  removed text is still in the file. A backup or a snapshot of the file system can
  still have it. To remove all of it at once, use
  `/session-log delete`, which also works when the tool is off. After you turn the
  tool off, the index stays until you delete it.
- Queries can't change anything. SQLite opens the index read-only. Before that,
  the tool refuses all but one `SELECT` or `WITH ... SELECT`, so `ATTACH`,
  `PRAGMA` and `load_extension` do not run. Loading of extensions is off.
- No text of a session goes to a log. The helper process has its error output
  closed, and a line that does not parse is left out without a word, since the
  parser's message would quote it.
- Subagents and swarm workers don't get the tool. The read guard and the sandbox
  hide the index from them as they hide the sessions
  ([Subagents](#subagents)), with the same limits: an ordinary subagent that
  tries to get at it can. `readOnlyShell` subagents and swarm workers can't read
  it when `subagents.hideSessions` is false either.
- Old text can hold instructions, also from a web page that an agent quoted. The
  tool's description tells the model to take it as a record.

## Pull Link

`pull_link` sends requests when the agent calls it. Auto-pull also sends them
for the links in a message that you type or send through RPC, before the model
starts (up to 5 links for each message). It does not read the messages that
extensions send or the tasks of subagents. Set `linkContext.autoPull` to
`false`, or use `/autopull off`, to send requests only for tool calls.
Auto-pull uses the same checks as the tool, and it does not read local or
private addresses. A video link in a message can install the media tools (see
below). Auto-pulled text goes into the context without a model decision, and
it can contain malicious instructions, as tool results can.

The host guard refuses a `pull_link` or `fetch_content` call to a host that
no user message, tool result, custom message or system prompt names. Some
models make up URLs and send them: Qwen3.8 builds call signed Alibaba OSS
"file proxy" links from their training data, also when their reasoning names
a different page. Each such request gives a third party your IP address, the
time and the URL. The guard works on the tool input (`url`, `urls` and
`proxy`), so a prompt rule is not necessary. It reads a URL as `pull_link`
does (no scheme means `https://`), and it refuses a URL that does not parse.

Model-written text does not name a host: the model's own messages, subagent
mail and reports, and a tool result that only repeats its own call's
arguments (a validation error, `echo`, a fetched page's header). Search
results count. On shared hosting domains (`aliyuncs.com`, `amazonaws.com`,
`github.io` and others) only the exact host counts, not a named parent.
Exact built-in official documentation hosts (`lib/link-context/documentation-sites.ts`,
ignoring `www.`, with no wildcard subdomain expansion) always pass. Naming
`github.com` also covers `raw.githubusercontent.com` and `gist.githubusercontent.com`,
and naming `gist.github.com` covers `gist.githubusercontent.com`.
Models from the providers in `linkContext.hostGuardExempt` (default
`["anthropic"]`) are not checked. The guard does not examine `bash` (for
example `curl`) or browser tools. A model can still launder a host: it can
write the host to a file and read the file back, or put it in a codemode
result that its own script built.

Pull Link reads only public `http` and `https` links and refuses links with credentials. It also refuses
local names, such as `localhost` or `.local` names, and literal private,
loopback, link-local, multicast and reserved addresses. It checks each
redirect in the same way and follows at most 5. It does not resolve DNS for
these requests, so a public name that points to a private address passes. It
sends `GITHUB_TOKEN` or `GH_TOKEN` only to GitHub's API. It refuses a response
body larger than 8 MB. It reuses a result for at most 30 minutes and keeps at
most 16 results in memory. Page text, posts and comments can contain malicious
instructions.

An X link reads the whole public conversation through FxTwitter
(`api.fxtwitter.com`): one request for each reply that has replies, each page
of quote posts and each level of quoted posts. One link uses at most 300
requests in 90 seconds, at most 6 at a time. FxTwitter allows 1000 requests a
minute from one address. Each request tells FxTwitter your IP address and the
post id. A Bluesky link uses one request for the reply tree, up to 10 for the
quote posts and up to 50 for their replies (4 at a time, in at most 90
seconds), all to `public.api.bsky.app`.

A TikTok video link with `comments` above 0 also reads TikTok's web comment
list (`www.tiktok.com/api/comment/list/`) when yt-dlp gives no comments. It
sends no cookies and no login. It uses at most 10 requests of 50 comments, with 300 ms
between them. Each request tells TikTok your IP address and the video id.
The comment text can contain malicious instructions.

A result of more than 12,000 characters is also saved to a file in
`~/.cache/pi-extras/link-context/full-text` (mode 0600), in the same untrusted
wrapper as the tool result, so that the agent can read the rest with its own
tools. A file is removed after 7 days, and the folder keeps at most 200 files.
The text in a file can contain malicious instructions, as the tool result can.

When a page refuses the plain request (HTTP 403, 429 or 503, a bot check, a
timeout or a dropped connection), Pull Link reads it again with a local
headless Chrome or Chromium that is already installed. It does not install a
browser. Set `linkContext.browser` to `false` to turn this off.

- The browser runs the page's scripts, as a normal visit does. The site and
  its ad and analytics services see a visit from your address.
- Each read uses a new temporary profile with no cookies or logins. The tool
  removes the profile after the read.
- The browser sends each request, also each redirect and each script, through
  a proxy on `127.0.0.1` in the tool. The proxy resolves the name and refuses
  private, loopback, link-local and reserved addresses. It connects to the
  address that it checked. WebRTC can use only the proxy.
- The tool stops the browser and all its processes after 30 seconds or when
  the call is cancelled. It keeps at most 8 MB of the page.
- Running as root, the browser starts with `--no-sandbox`, because Chrome
  does not start as root with its sandbox.

The first video link downloads the media tools into
`~/.cache/pi-extras/link-context` (or under `XDG_CACHE_HOME`, or
`PI_LINK_CONTEXT_HOME`) and runs them:

- uv, when the tool finds no recent uv: from `github.com/astral-sh/uv`
  releases, pinned and SHA-256 checked.
- Python 3.12 through uv, and the newest `yt-dlp`, `youtube-transcript-api`,
  `imageio-ffmpeg` and `pillow` from PyPI. The tool does not pin these
  versions. The `bgutil-ytdlp-pot-provider` plugin from PyPI gets the version
  of the token provider below.
- The bgutil token provider: the latest release tag from GitHub's API, a
  `git clone` of that tag, `npm ci --ignore-scripts` and a TypeScript build.
  It runs with the Node that runs Pi.
- For a video without captions, `mlx-whisper` or `faster-whisper` from PyPI.
  On the first transcription, that package downloads its speech model from
  Hugging Face: `mlx-community/whisper-large-v3-turbo` on Apple silicon,
  `Systran/faster-whisper-small` on other hosts, or `linkContext.asrModel`.
  The tool does not pin or check the model. This download does not go through
  the guard proxy.

The tool updates the PyPI packages and the token provider every
`linkContext.refreshDays` days (default 3). It also updates them when a new
pi-extras version changes the package list. With `PI_OFFLINE=1`, `true` or
`yes`, it does not install, update or look up a release. It then uses only
the installed tools. But a speech model that is not in the Hugging Face cache
still downloads on the first transcription, also with `PI_OFFLINE`.

The install steps and the media tools get only a small set of variables. These
are the path, the home folder, the user name and shell, the locale and time
zone, and the temporary and `XDG_` folders. They also get the Hugging Face cache
folders and the proxy and certificate settings. Only the install steps
(`tar`, `uv`, `pip`, `git`, `npm` and the TypeScript build) also get the
`UV_`, `PIP_`, `npm_config_` and `NPM_CONFIG_` settings. yt-dlp, the media
helper and the token provider get no variable whose name contains `TOKEN`,
`PASSWORD`, `AUTH`, `SECRET` or `KEY`.

yt-dlp, its HTTP libraries and ffmpeg send each HTTP request through a guard
proxy on the loopback address. This includes redirects, manifests and
fragments. The proxy resolves each name itself and connects only to the
addresses that it checked. It refuses private, loopback, link-local,
metadata and reserved addresses.

When you set `linkContext.proxy` or a proxy variable, such as `HTTPS_PROXY`,
the guard stays on:

- The guard checks each request in the same way. Then it sends the request
  to your proxy and not to the site. `linkContext.proxy` comes before the
  variables. With `linkContext.proxy`, the tool ignores `NO_PROXY`.
- The variables follow the rules of yt-dlp. HTTPS goes to `HTTPS_PROXY`,
  then `HTTP_PROXY`, then `ALL_PROXY`. Plain HTTP goes to `HTTP_PROXY`, then
  `ALL_PROXY`. A host in `NO_PROXY` gets a direct connection after the check.
- The guard takes the place of your proxy in the settings of yt-dlp, the
  YouTube transcript client and the proxy variables. Then no client can get
  to your proxy without the check.
- Your proxy gets the IP address that the guard checked, not the name. A
  DNS answer that changes after the check cannot send your proxy to a
  private address. The guard tries IPv4 addresses first, because many proxies
  have no IPv6 route. If your proxy cannot get to one address, the guard
  tries the next one.
- An HTTP proxy gets each request in a `CONNECT` tunnel to the IP address,
  also a plain `http` request. Then the site gets its own `Host` header.
- The guard can use `http://`, `https://` (with a verified certificate),
  `socks5://`, `socks5h://`, `socks4://` and `socks4a://` proxies. A proxy
  URL without a scheme is `http://`, and `socks://` is `socks4://`, as in
  yt-dlp. The guard sends the user name and password from the URL to your
  proxy only. It does not write them in a message or a log. For other proxy
  URLs, the tool stops before it sends a request. It never connects without
  the guard.
- When your proxy fails, the request fails with a message that gives the
  host and port of the proxy and the reason.

The guard has these limits with your proxy:

- The guard finds each name with the DNS of this host, also for
  `socks5h://`. DNS lookups do not go through your proxy, and `.onion` names
  do not work. A proxy with rules for names sees only IP addresses.
- The guard cannot see a name that is private only in the network of your
  proxy.
- An HTTP proxy can get only a Basic login.
- Some proxies, such as Squid and tinyproxy with their default rules, refuse
  a `CONNECT` tunnel to port 80. Then the guard sends a plain `http` request
  with the IP address in the request line and keeps the `Host` header. Such a
  proxy makes a new `Host` header from the IP address, so some sites do not
  answer correctly.

These downloader limits apply with or without your proxy:

- The tool downloads media and captions only from `http`, `https` and `data`
  URLs. It refuses other protocols, such as `ftp://`, `rtmp://` or `rtsp://`.
- yt-dlp runs no external downloader except ffmpeg, so not `rtmpdump`,
  `aria2c`, `curl` or `mpv`.
- When ffmpeg downloads media, it reads only HTTP and HTTPS, and the encrypted
  and inline parts of HLS.
- One media download stops at 2 GiB of video or 1 GiB of audio. The tool does
  not download live streams.

The tool writes `state.json` and `provision.log` in the media folder. It keeps
downloads and frames in its `pulls` folder. Each video call removes the
folders that are older than 2 days. yt-dlp gets a copy of the
`linkContext.cookies` file in a private temporary folder. The tool removes
that copy when the media helper stops.

## Voice

Audio is transcribed on your machine and is not sent anywhere. Recordings are
held in memory only for the length of a dictation and are never written to
disk. The transcript is inserted into the editor, not submitted; it reaches
your model provider only if you send it.

Setup downloads, into `PI_VOICE_HOME` (default `~/.cache/pi-extras/voice`):

- uv from `github.com/astral-sh/uv` releases, pinned and SHA-256 checked.
- Python 3.12 through uv, and the `sherpa-onnx` and `numpy` wheels from PyPI.
  The MLX backend adds `parakeet-mlx` and its dependencies.
- The English model and the voice detector from the `k2-fsa/sherpa-onnx`
  GitHub releases. Parakeet v3 from
  `csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8` and, for MLX,
  `mlx-community/parakeet-tdt-0.6b-v3`, both on Hugging Face at a pinned
  revision. Every model file is SHA-256 checked before use.

`PI_OFFLINE=1`, `true` or `yes` skips setup; voice then uses only what is
already installed.
Setup starts only when you use voice: at your first dictation, with
`/voice setup`, or when `/voice model` picks a model that is not installed. A
model that an earlier session did not finish continues at the first dictation
of a later session, and one day after a failed download at the earliest. A
session start downloads nothing and runs no microphone
check.

Sessions talk to the daemon over a Unix socket in `PI_VOICE_HOME` that only your
user can open. The daemon exits when it goes unused or no Pi session is open.
Over SSH on macOS, capture runs as a per-dictation launchd job in your GUI
session that streams audio over another user-only socket; the job is removed
when the dictation ends, and jobs left by a crashed session are cleaned up on
the next start. macOS asks you to allow `ffmpeg` to use the microphone.

Voice writes local logs in `PI_VOICE_HOME`: `provision.log`, `daemon.log` and
`voice.log`. They hold status lines and error messages. They do not record
audio or transcripts.

## Computer Use

Off unless `PI_COMPUTER_USE=on`, and only on macOS. When enabled, the agent can
see and operate the apps you allow: it reads their accessibility trees and
screenshots, and clicks, types and scrolls in them. Screenshots and app text
enter the conversation only when the agent's script emits them, and then reach
your model provider like any other tool output.

Before each start, the codex helper in the ChatGPT app and the Computer Use
client are checked with `codesign`: both must be validly signed by OpenAI (team
`2DC432GLL2`), and the helper must be the `codex` binary the Computer Use service
accepts. The client runs as a child of that helper, outside Codex's sandbox,
because the sandbox stops it from reaching the service. It is a one-shot
launchd job in your desktop session, wired to user-only pipes in a private
temporary directory, and is removed when it exits; jobs left by a crashed
session are removed on the next start. Agent scripts run in a separate V8
context on a worker thread with no Node globals; that is for isolation and
runaway loops, not a security boundary.

The Computer Use service asks before the agent first uses each app, and Pi
answers only with your choice. The dialog defaults to "Don't allow", shows the
service's risk warning, and closes if the call is cancelled; an answer given
after that is ignored. Without a UI, a dismissed dialog or any other kind of
request from the service, the answer is no. Agent scripts cannot reach the
dialog or the answer.

"Always allow" is kept by the service in
`~/Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/Library/Application Support/Software/ComputerUseAppApprovals.json`,
shared with ChatGPT and Codex computer use. `/computer-use` changes it only
after you confirm, only when it has the exact format the ChatGPT app writes,
and by replacing it atomically; it never changes anything else there.

The apps mode in `/computer-use` applies on top of that file and is read on
every call from `pi-extras.json` in Pi's agent directory. Allow none refuses
every computer use call before the client is contacted. Allow all answers every
app request with yes for the client session only, without asking, even with
no UI, and never writes the approvals file; it needs a confirmation to turn
on. When a session sees that Allow all was turned off, it restarts its client
before the next call, so those session approvals end. Unchecking an app also
restarts the client, ending any approval it held for this session.

This is consent, not containment. Any process running as you, including an
agent with shell access, can edit these files or start the Computer Use client
itself, as it could with ChatGPT's or Codex's own integration. Keep that in
mind before giving an agent both computer use and an unrestricted shell.

## Shell Jobs

Commands execute locally without stdin or a TTY. They use the shell and
environment of Pi's bash tool. That is `shellPath` and `shellCommandPrefix`,
Pi's bin directory first in `PATH`, and the `PI_` session variables of this
session, not of a parent Pi. Jobs use process groups so they
can be cancelled; do not detach again inside a job. When a job's command exits,
the extension stops the processes still in its group. The completion then says
that it stopped them, with their number when `pgrep` can count them. Logs live
in temporary files and may contain whatever a command prints, including
secrets. Bounded completion snippets and requested logs enter the conversation.
Do not use these tools for
commands that print credentials. A job's id, and its log file's name, is made
from its title or command. `/reload` retains managed jobs; leaving the
session stops them according to the extension lifecycle.

On Linux with a user systemd, bash calls and shell jobs of all your Pi sessions
run in one slice, `app-piwork.slice`, with a shared memory limit. Pi writes the
slice's `memory.max` at each start, and every 2 seconds while a call or job
runs. The limit protects the
machine from too much work at once. It does not contain a command: a command
runs as you, so it can change the limit or start a unit outside the slice. See
[Shell memory](../README.md#shell-memory).

The Bash Default Timeout extension does not sandbox commands. It only supplies
a default timeout for bash and powershell calls that omit one. Explicit
timeouts remain unchanged, also an invalid one such as `0`, so Pi reports the
problem. Subagent children apply the same default to their `bash` and
`powershell` calls, also when a package filter turns off the extension for
main.

## Subagents

Children are Pi sessions in the same process, with your permissions. A child
gets the parent's active tools except the names in `childToolsExclude` and
these:

- subagent tools: `subagent`, `message`, `stop_subagent`, `subagents_enable`,
  `bg_wait` and `subagent_supervisor`
- mesh tools: `agent_send`, `agent_request` and `list_peers`
- pi-intercom tools: `intercom` and `contact_supervisor`
- goal tools: `get_goal`, `create_goal`, `propose_goal_draft`,
  `complete_goal` and `update_goal_progress`
- shell job tools: `shell_job_start` and `shell_job`
- `computer_use`, `windows_use`, `usage`, `codemode` and `tool_search`

A child then gets its own `message` tool, and its own `subagent` and
`stop_subagent` when it may start subagents. With `subagents.codemode` set to `"on"` or
`"only"`, a child also gets its own `codemode` tool. Its scripts reach only
that child's tools, and each call in a script passes the same edit, read,
budget and bash guards as a direct call. A read-only child keeps only
tools that can't change your files or run commands that the model chooses.
These are Pi's `read`, `grep`, `find` and `ls`, and the search and fetch tools
`pull_link`, `kagi_search`, `web_search`, `fetch_content`,
`get_search_content` and `web_fetch`. `pull_link` can install and run its
media tools, and `fetch_content` can clone a repository into a temporary
folder. Every other tool is dropped, also `bash`, `edit`, `write`, `powershell` and unknown
extension and MCP tools. A spawn with `readOnly: true` that lists another tool
in `tools` is refused. Children load the extensions that provide their
tools, Cache Compaction and a quota guard. The guard never hibernates for
quotas; it waits out short rate limits within the bounded backoff described
above. Your context files (`AGENTS.md`), `SYSTEM.md`, `APPEND_SYSTEM.md` and
skills load as they do for the parent. A child started with `cwd` works in that directory instead: its
`AGENTS.md` and relative paths come from there, as when you start Pi there.
That directory's project settings and resources (`.pi/`, such as `shellPath`
and `shellCommandPrefix`) load only as Pi would decide at a start with no one
to ask: nothing there needs trust, you trusted the directory before, or
`defaultProjectTrust` is `"always"`. Otherwise they are not loaded. A worktree
made from a `cwd` takes the trust of the directory it was made from. A child
without a `cwd` follows the parent's trust decision. It loads the project's
`.pi/` settings and resources only when the parent trusts the project. A
worktree child without a `cwd` starts at the top of its worktree. When that
top is not the parent's directory, the child takes the trust of the
repository's top, by the rule for a `cwd`. The
same rule applies to the project's thinking settings for children and to
the project's model guide (`.pi/subagent-models.md`). It also applies to how
the agent inspector shows a chat. A
`cwd` must name an existing directory without control characters; it is
resolved to its real path before use and is never passed to a shell. A
read-only child's subagents can't make a worktree from a `cwd`, because `git worktree add` runs that
repository's hooks. Children use the parent's model credentials. When
`models.json` changed, a child launch reads it into the parent's model list
before it picks the child's model, as `/model` does. First, Pi's own loader
checks the file in a separate model list with no credentials. That list also
gets each provider that an extension registered from a configuration, because
`models.json` can also change those providers. A file with an error is not
read, so a half-saved file can't remove a custom provider of the parent. A
provider that an extension made in code keeps its own definition when the
file has an error for it.

A worktree child's `bash` commands run in an OS sandbox on macOS and on Linux
with `bwrap`. The sandbox stops unintended writes into the parent's checkout.
It is not a boundary against a hostile child. The child can still write
outside the repository, for example `~/.gitconfig`, and it runs with your
permissions.

A child started with `readOnlyShell: true` is read-only and also gets `bash`.
This works on Linux only. Each of its commands runs under bwrap with a
read-only root, an empty private `/tmp`, a new `/dev` and `/proc`, its own
network namespace with only loopback, and its own process and IPC namespaces. A seccomp filter refuses
`socket(AF_UNIX)` and `io_uring_setup`, because a read-only mount does not
stop a connection to a Unix socket: the herdr socket, the Pi broker, the user
D-Bus or a container engine could make other programs write for the child.
The filter refuses all calls of other architectures (x32 and 32-bit), and it
is known only for x86_64 and arm64; on other architectures the spawn is
refused. The filter goes to bwrap through a pipe from the command line, so
no file holds it that another child could change. Limits: the child can read
every file that you can read, except the logins and sessions below, it can open for write a FIFO
or a device node that it can see, and a command can still use CPU, memory
and time. macOS has no read-only shell: a sandbox-exec profile that allows by
default leaves Mach and XPC services (`launchctl`, `osascript`, `open`,
`cfprefsd`) that can write for the command. Where no sandbox runs, the spawn
is refused, and a child whose sandbox stops working gets a `bash` that
refuses every command.

### Children on Antigravity models

The provider `antigravity` (pi-antigravity-thin-client) starts Google's own agent,
`agy`, which runs its own shell and edit tools. Pi's tool list does not hold it
back. So each child has an `agy` process of its own, which works in the child's
folder and ends with the child, and the child's sandbox holds the whole process.

A child that may write:

- In a worktree, `agy` runs in the sandbox of the child's `bash`: it can't write
  into the checkout that the worktree came from, and the sessions of other agents
  are hidden. It can write elsewhere, as that `bash` can. Where no sandbox runs,
  Pi warns once and `agy` runs without one, as `bash` does.
- Without a worktree, `agy` runs without a sandbox and can read the sessions of
  other agents.
- A `tools` list without `bash`, `edit` or `write` is refused, because `agy` would
  not follow it. A swarm worker that writes is refused, because it has no shell, or
  one with no network, and `agy` would follow neither.

The whole `agy` process of a read-only child or swarm worker runs under bwrap, in
the view of a `readOnlyShell` child:

- Every file is read-only, and `/tmp` is private to the process. The logins and
  sessions named below are hidden, also from a `readOnly` child without a shell.
  They stay hidden when another program renews a login while `agy` runs: the
  folders that hold them are made again without them when `agy` starts. A file
  that comes new into such a folder later, for example at the top of your home
  folder, is not seen.
- `agy` sees its own folders (`~/.gemini`, `~/.config/antigravity` and
  `~/.cache/antigravity`) and can write there, but the changes stay in memory and
  end with the process. So it can't leave a setting, a plugin or a program that a
  later `agy` outside the sandbox would use.
- The seccomp filter refuses Unix sockets, and variables that look like a login
  are taken out of the environment.

These things stay open for a read-only child:

- The network. `agy` needs it for its model, so its shell can send out what it
  can read, and it can reach services on this machine that listen on TCP. A
  service that changes files for anyone who asks can do so for `agy` too.
- `agy`'s own login. `agy` must read it, so its shell can too.
- `agy`'s history. The folders `conversations`, `brain` and `annotations` in
  `~/.gemini/antigravity-cli` hold the conversations of all sessions, and `agy`
  can read and change them.

The two packages meet in a registry on `globalThis` that
`lib/subagents/antigravity.ts` describes. A read-only child on an Antigravity
model is refused at its spawn and again at each launch when no loaded
pi-antigravity-thin-client is in that registry, and when the sandbox can't run
(macOS, Windows, no bwrap, bwrap before 0.11). A child that works in
another folder than main, such as a worktree, is refused without such a client too,
because an older one starts `agy` in main's folder. A child that may write and works
in main's folder runs there, as before. A virtual model that can pick
an Antigravity model needs such a client for the same children, and what `agy` can't
follow is refused when the model picks it. The other direction has no guard: a
pi-extras before 0.56.3 tells the client nothing, so its children on Antigravity can
write, and work in main's folder.

### Hidden logins and sessions

Swarm workers and `readOnlyShell` children can't read your logins, keys and
shell histories, or the index of [Session Log](#session-log): known files and folders in your home folder, Pi's `auth.json`
and `models.json`, and what `subagents.hidePaths` names. The read tools refuse
them before and after the call, as they do `/proc/<pid>`, where Pi's own
environment shows. The sandbox covers them anew for each command, and the shell
gets no environment variable whose name or value looks like a login. A subagent
of such a child goes without them too. It is a list of known places, copies
beside them and names under `~/.config` that say what they hold: a secret
elsewhere, such as a `.env` in the repository, stays readable. A login file that
another program replaces by a rename while a command of the child runs can be
read by that command, since the cover goes with the old file; the folders on the
list have no such gap. Other children can read them, since their work can need a
login.

Children can't read the sessions and reports of other agents, main's
session, or the index of all sessions ([Session Log](#session-log)). `read`, `grep`, `find` and `ls` refuse those paths before and after
the call, `edit` and `write` refuse them, and the bash of every child runs
with them hidden (bwrap or sandbox-exec), unless `hideSessions` is false.
Where no sandbox runs, the bash of a child can still read them, and the
parent sees a warning. This keeps an honest child from reading them by
accident. It is not a boundary against a hostile child: a writer child's
bash keeps the host's `/proc`, network and Unix sockets, so it can reach
those files through `/proc/<pid>/root` or through a service (for example
`systemd-run --user` over the user D-Bus). Tools other than these six are
not checked; a tool from another extension that reads local files can read
them.

Main also runs git in a child's worktree: for the report, for the check of
which files a `bash` call changed, and to make a worktree for the child's own
subagent. For these three uses, main gives git the worktree's own git folder
and the repository's shared git folder, and does not follow the worktree's
`.git` file. Main's other git calls in a worktree run only `git rev-parse`,
which follows that file but runs no program.
It also turns off fsmonitor, hooks, automatic gc and submodules. Git then
reads its config only from your own config files and the parent's repository.
The sandbox keeps those read-only, and also the worktree's `config.worktree`.
The report's apply command runs git only in the parent's checkout, on a
snapshot that main wrote. When that checkout is itself a child's worktree, the
command gives git that worktree's verified git folders too. A worktree child
can name a `cwd` for its subagents only inside its own worktree. So main never
makes a worktree in a repository that the child chose. So git in main does not run a program that the child put in the git
data or in its worktree. These are the limits:
- Your own config. A hostile child can write `~/.gitconfig`, and git in main
  then reads it.
- Systems with no sandbox (Windows, or Linux without `bwrap`). There, the
  child can also write the parent's git data.
- The edit guard has the same limit as the sandbox. A command that the child
  leaves running in the background can change a link between the check of an
  `edit` or `write` path and the write.

Child sessions are written under
`PI_CODING_AGENT_DIR/sessions/subagents/<parent session id>/`. An `index.json`
there, readable only by you, stores each child's full task, model settings,
state, session path, run count, `cwd`, checkout path, the names in `after`,
the `check` command and the last check result. A lease stops two Pi processes from driving
the same children, and a lease held under another hostname is never taken
over. `/subagents takeover` ends the owner of a lease only after you confirm,
only for a process of the same user on the same host, and never this Pi
process. It sends SIGTERM and SIGCONT, never SIGKILL, and it opens the
children only after the owner lets the lease go or exits. A `/reload` keeps children running: the new copy of the extension takes
them over in the same process and keeps the lease. When it can't, it
interrupts them. By default, only such an interruption resumes children on its
own, at most one time for each child. A restart or crash only notifies. Orphans, grandchildren,
children whose workspace moved and children whose model is no longer allowed
never resume on their own. A resumed child is told to check files first,
because an interrupted tool may have changed them. Orphan sessions restore
read-only. `subagents.resumePolicy: "notify"` turns automatic resume off.
Restoring only reads transcripts and never rewrites them. The run log,
`PI_CODING_AGENT_DIR/subagents/runs.jsonl`, keeps the first 200 characters of
each task, the model, timings, tool-call counts, usage, the session path and
any error. The file has mode 0600, and a new `subagents` directory has mode
0700. `PI_CODING_AGENT_DIR/subagents/reload.log` gets one line, with no
task text, when a `/reload` could not keep the children or did not take them
over in time. The warnings of that interruption also go there, such as a run
log or index that can't be written. The index also keeps mail to main that a
`/reload` could not hand over, until the next session start posts it. Delete
these files whenever you like. Nothing is sent anywhere except the child's own
model requests.

A forked child's system prompt carries a condensed copy of the conversation:
user and assistant text and one line per tool call, not tool output.

A check is a shell command that Subagents runs for a child when a run of the
child ends normally. Only main, or a child that can run `bash` itself, can set
one. That child must not be read-only and must have `bash` in its tools. A
`message` can set a check only on one of the sender's own subagents. So a
child in a worktree sandbox can't run a command in the directory of another
agent. The check runs through the child's own `bash` tool, in the child's
directory. It uses the `shellPath` and `shellCommandPrefix` that the child's
settings and project trust give, and the child's worktree sandbox. It gets no
stdin. A timeout stops it after 10 minutes, or after `checkTimeoutMinutes`
(60 at most). A timeout, a stop or the end of the session kills its full
process group. The files that it changes count as changes from the child's
`bash` for the edit lock. `index.json` keeps the command, so the next run of
the child runs it again. The last lines of its output go into the report and
the report file, and from there into the context of the parent.

### Swarm

A swarm run starts at once, with no approval prompt (owner decision,
2026-12-16): an overnight session must never block on one. It starts in any
mode (terminal, print, JSON, RPC). The `swarm` tool refuses in every subagent
at any depth, and children never get it. With no person in the loop, the trust
root is the caps and the sandbox:

- A model can start a run that the user did not ask for. The caps below limit
  what such a run spends, and the model list limits where it spends.
- The sandbox and the read-only default limit what it can change: workers
  read, and a writer changes only its own git worktree, which waits for one
  merge step that the user does.
- Workers have the web tools unless the script says `web: false`, and a URL can
  carry data out. The run's plan says when web is on. Three things limit what a
  page that misleads a worker can do. A fetch goes only to a host that the
  worker's task or a tool result names. No worker can read your logins,
  keys and shell histories (`lib/subagents/secrets.ts`). And a worker with the
  web reads only this session's repository, or what the script's `read` names,
  with the system, toolchains, its skills and the pages it saved
  (`lib/subagents/reach.ts`). Inside a skill folder, login-named files (such as
  `.env` and keys) and, when the skill is a git project root, `.git` and
  gitignored files outside dependency folders stay hidden
  (`lib/subagents/skill-files.ts`). A project can't widen this with its own files: git
  data elsewhere counts only when it names the project back
  (`lib/subagents/reach-git.ts`), and a link out of the project is not followed,
  except to a dependency folder of the same name, such as `node_modules`. A
  GitHub repository is looked up without a login first, and one that is not
  public is not fetched, since pi-web-access clones with the user's `gh` login
  (`lib/subagents/public-repos.ts`). A call that asks a fetch tool for a saved
  login (`auth`) is refused (`lib/subagents/without-logins.ts`). Its shell starts
  from an empty root that holds only those places, mounted read-only.
- What is in those places can still go out through a URL, a `.env` in the
  repository too. The script that main writes chooses `read`, and the plan shows
  it. Use `web: false` for work on files that must not leave the machine. With
  `web: false` and no `read`, workers read what you can read without the logins.
  In every case the text that a worker reads goes to its model's provider.
- The plan (phases, agents, models, allowance estimate, caps, args, sandbox,
  web) stays on the run as data and in the tool result, and
  `/swarm script <id>` shows the script, so a person can check a run after it
  starts and stop it with `/swarm stop <id>`.

The script that the model writes runs in a separate Node process, inside a V8 context of its own
with only the swarm API. A vm context is not a security boundary (review found
two ways out of it), so the process is the boundary:

- Node's permission model with no grant: the process can't read or write
  files, start processes or workers, load addons, use the inspector or, on
  Node 25.3 and later, open the network or a Unix socket.
- No code from strings (`--disallow-code-generation-from-strings`), and a
  256 MB heap.
- No environment, the file system root as its folder, and no `process.kill`,
  `getBuiltinModule`, `require` or similar functions left in its realm.
- On Linux where unprivileged user namespaces work, new user, network and
  process namespaces: no IP or abstract sockets, and no other process to
  signal. A network namespace does not close a Unix socket with a path (the
  user's D-Bus, for example), so a run needs Node 25.3 or later, whose
  permission model refuses those too, unless `swarm.allowReducedSandbox` is
  true.
  `setpriv --pdeathsig` ends it when Pi ends, also when Pi is killed.
- A core limit of 0, so a script that runs out of memory writes no core file.
- With a user systemd, a cgroup scope with a memory limit of twice the heap,
  no swap and at most 64 tasks. The scope sits under the user's systemd, not
  under Pi's own cgroup, so limits that a unit puts on Pi (a CPU quota, an IP
  filter) do not reach the script's process.

The run's plan names what this host gives (for example "process + namespaces +
cgroup") and each part that is missing.

Only lines of text cross between Pi and the process. Pi holds the bridge's
limits itself, so lines that escaped code writes can't go past them: at most
128 calls at once, 10,001 in all, 1,001 log lines and 200 phases, one call of
at most 4,000,000 characters as JSON and 64,000,000 in all calls that wait (a
vote counts 9 times, since each voter holds its prompt), a result of at most
4,000,000, values of at most 256 levels of nesting, and a
worker reply of at most 4,000,000 characters for its schema check. A line of a kind that the script's own code never
writes, or a line that is not a message, ends the run at once. After a run
ends, Pi parses no line still in the pipe. So Pi's main thread does a bounded
amount of work. Inside the context, the
script has no typed arrays, `ArrayBuffer`, `Atomics` or `Intl`, and it can't
read stack frames. Pi reads the script's `meta` block as data before the run
starts and never runs it. The plan, the view and the report remove terminal
control codes and bidi controls from model and script text. The report ends
the script's result and error at a line that is new for each report, and a
failed agent's reason never quotes its reply. The bridge builds each call's payload with no prototype, so a `toJSON`
that the script puts on `Object.prototype` can't rewrite a call, and Pi checks
vote()'s voter count itself.

Workers are subagents with the same guards as any child, and these limits:

- With `swarm.vm` (experimental) a read-only worker's shell and read tools work
  in a VM with its own kernel. The VM gets copies of the repositories,
  without the files that git ignores and those that hold your logins, and the folders where the
  web tools save pages, all read-only. It gets no environment of the host and an
  empty list of allowed hosts. The copies have the whole git history, so a
  secret that was ever committed is there, as it is in the host's sandbox. Each worker is a user with no capabilities, and
  the VM's root is not for workers. Skills are read on the host, behind the same
  read guard. The web tools run on the host, so what a worker sends to them can
  leave the machine.
- Only `/swarm vm setup` installs the VM. No tool of the model and no swarm
  worker can start it; an agent with a shell on the host can, as it can run any
  command of yours. It runs `npm ci` with a lock file that pins each package and its
  checksum, and with no install scripts. The image comes from this project's
  GitHub releases, or from the address in `PI_EXTRAS_SWARM_VM_URL`. Its SHA-256
  is in pi-extras itself, so a file that anyone changed later is deleted
  unopened. The VM is turned on only after a trial VM has worked.
- The program that runs the VM is the one that npm installs with Gondolin, or
  QEMU from your `PATH`.
- Read-only by default. A writer must use its own git worktree. It gets only
  the read-only tools, `edit` and `write`, and with `shell: true` a `bash`. It
  gets no MCP or extension tool, so it can't push or publish. The report lists
  the worktree for one merge step.
- A writer's `bash` and its `check` run code that the worker wrote, so their
  sandbox is that of a `readOnlyShell` child with one change: the files of the
  worktree can be written. This is stricter than the sandbox of a subagent in a
  worktree, which has the network and can commit. The checkout, all git data
  (with the worktree's own `.git` file) and the home folder are read-only.
  Logins and sessions are hidden, reads keep to what the run may read, and
  `/tmp` is private. There is no network, and Unix sockets are refused. A
  `node_modules/.cache` that exists in the checkout is covered by an empty
  folder in memory for each command. When a command ends, times out or is
  stopped, all its processes end. The sandbox sets no limit on CPU time, memory
  or the disk space of the worktree.
- Such a worker's tools run one after the other. So no command can swap a path
  in the worktree for a link while `edit` or `write` uses that path.
- Where this sandbox can't run (macOS, Windows, no bwrap), a call with `check` or
  `shell` for a writer is refused. There is no fallback without a sandbox.
- A passed check says what the command said, and no more. The worker can change
  tests in its worktree, and code that it wrote runs in the check. Read the
  change before you apply it. The check's output is the worker's words: the
  report puts it with the data that is marked as worker output.
- No `subagent` or `stop_subagent` tool, and no artifact, Postbox or intercom
  tools, also as a writer. Only the run itself can message a worker, and
  teammates on its message board, when the script gives it one. A worker's
  `message` tool reaches only that board.
- A [message board](swarm.md#message-boards) post carries plain text without
  control codes and cannot change a teammate's tools, folders, sandbox or model.
  Each post arrives marked as worker output (data, not instructions) and ends at
  a fresh `swarm-data-<8 hex digits>` line. That delimiter stops a worker from
  forging the end of a post. Because posts arrive as user messages, the fetch
  host guard strips them before checking allowed hosts
  (`lib/link-context/host-guard.ts`). A host named only in a post does not allow
  a fetch. Untrusted web content can still mislead a worker into posting false
  claims to teammates. All workers in a run share the same web setting and
  folders, so teammates reach no more than if they read that page themselves.
- Each board uses a random ID stored only on its workers' records while the run
  is live. No other run or session can read it or post to it.
- Models only from `swarm.models`. `deepseek-v4.1-flash-fast` is always refused.
- A worker's reply is data for the script, never an instruction. The report
  to main marks the result as worker output.

A run has no limit on what it spends unless you set one (owner decision,
2026-12-23): not on agents, turns, time, or a provider's window. 16 agents work
at once. So a model that starts a run can use up a provider's window, or spend
money on a provider that bills by use. To bound that, set `swarm.maxAgents`,
`swarm.maxTurns`, `swarm.maxWallMinutes`, `swarm.workerMaxMinutes`, or
`subagents.maxRunCost` for each worker, and list only the models in
`swarm.models` that a run may spend on. A script's `meta.caps` can limit its own
run, never raise your limits. The band above the editor shows what a live run
spent, and `/swarm stop <id>` ends it. See [swarm.md](swarm.md#limits).

A model whose provider turns agents away gets one agent at a time, whose
request has the bounded retries of any subagent, at the reset time that the
provider names and once an hour before it, or at least 15 seconds and then up
to 15 minutes apart, so a run does not flood a provider that is down. When a
limit names no reset, the run asks the footer's poller for a new reading of
that provider's usage windows, under the poller's own rate rules. The message
to main about the delay quotes the provider's words as data, on one line,
without control codes, and at most 200 characters.

A print or JSON session waits while its swarm run is live, so a headless call
that starts a swarm can take as long as the run, also while the run waits for a
provider's reset.

The journal (`<session>.swarm-<id>.json`, mode 0600) keeps the script, its
`args`, each worker's result and posts, and the log lines.

`/swarm resume <id>` reads a journal of this session as data. The id must have
the shape of a run id, so no path comes in through it. The file must be a
regular file of at most 256 MiB (it opens without blocking, so a FIFO can't hang
Pi), and its own id must be the id asked for. Only calls with a well-formed
key count. A writer's worktree must be an absolute path that still exists, and
its texts lose control codes. One live run at a time may resume a journal.

Saved scripts load from `~/.pi/agent/swarms/`, and from
`<project>/.pi/swarms/` only when Pi trusts the project. They are read as
regular files under the size limit. A save never writes through a symlink: it
refuses a link at the target and renames a new file into place.

## Tool Display

Tool Display re-registers Pi's built-in `read`, `bash`, `edit`, `write`,
`grep`, `find` and `ls` tools with the definitions Pi itself builds, including
the shell path, command prefix and image settings from your settings files
(project settings only when the project is trusted), and replaces how their
rows are drawn. It sends nothing anywhere. Command text, file contents and tool
output shown in rows are stripped of terminal control sequences before they
are drawn. To show thinking as a live tail, it wraps how Pi's assistant message
component lays out its content; what the model wrote and what is saved in the
session are unchanged.

To draw every other tool's rows, Tool Display replaces three lookups on Pi's
tool row component (`getRenderShell`, `getCallRenderer` and
`getResultRenderer`) for as long as Pi runs, in the terminal UI only. The
tools themselves, what they are sent and what they return are unchanged; only
the renderer that draws a row changes. Other extensions' renderers are still
called, with their own state, to borrow the call line and result lines shown
under the band. When one throws, the row shows the call's arguments and the
result's text instead, stripped of terminal control sequences.
`/tool-display others off` stops this for other extensions' tools.

Folded mode (`/tool-display folded on`, off by default) wraps the render of
Pi's chat container. It finds that container in Pi's layout through a widget
that draws nothing and is removed immediately. Each row still renders; the lines

[Showing lines 1-840 of 1110 (50.0KB limit). Use offset=841 to continue.]