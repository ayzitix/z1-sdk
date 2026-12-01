# z1 SDK

The `z1` workspace behind the CLI: a journaled node-graph agent SDK where model
providers, tools, filesystem access and the agent loop are nodes, and modules
can also provide ambient services.

## Quickstart

```sh
cd z1
pnpm install
pnpm -C z1 build
pnpm -C z1 test

pnpm z1 run --template agent.loop --message 'hello' --json
```

See `SPEC.md` for the normative contract and `examples/` for runnable graphs and
modules.

## Service modules

A module can provide an ambient service instead of (or as well as) nodes. v1
supports `llm`, `tools`, `fs`, `artifacts` and `memory`. A service-only module
declares empty `nodes` and a `services` list:

```json
{
  "schemaVersion": 1,
  "id": "com.example.echo-llm",
  "version": "1.0.0",
  "title": "Echo LLM service",
  "license": "MIT",
  "engines": { "z1": ">=0.1.0" },
  "entry": "index.js",
  "nodes": [],
  "services": [{ "id": "llm", "kind": "llm", "mode": "worker" }]
}
```

`index.js` exports `services`, a map of factories that receive
`{ moduleId, version, directory, config, log, get }`:

```js
export const nodes = [] // required by the worker bootstrap

export const services = {
  llm: (ctx) => ({
    async chat(request, onDelta) {
      return {
        message: { role: 'assistant', content: 'echo-llm: hello' },
        toolCalls: [],
        stopReason: 'stop',
      }
    },
  }),
}
```

**Security:** `mode` defaults to `worker`, so a service runs in the module's
child process next to its nodes and reaches the host only through the
capability broker — declared `fs`/`net` capabilities apply, and an approval
request from worker code is refused. `mode: 'host'` imports the service into
the host process and therefore requires `trusted: true`; that is the escape
hatch for code you are willing to run with full host reach. A legacy
declaration with `trusted: true` and no `mode` is a host service.

Run the example:

```sh
pnpm z1 module propose z1/examples/modules/echo-llm --modules-dir /tmp/z1-modules
pnpm z1 module approve com.example.echo-llm --modules-dir /tmp/z1-modules
pnpm z1 module list --modules-dir /tmp/z1-modules   # shows `services: llm(worker)`

pnpm z1 run --template agent.loop --message 'hello' \
  --json --db /tmp/z1-modules.db --modules-dir /tmp/z1-modules
```

The answer is `echo-llm: hello`. Precedence per run is
`overrides > approved service module > built-in default`; the highest module
version wins when several provide the same kind (ties keep the lower module
id, across both modes). Pass `--no-service-modules` (or `Z1_SERVICE_MODULES=0`,
or `"useServiceModules": false` in `z1.config.json`) to ignore all service
modules and fall back to the built-ins.

## MCP servers

`@z1/mcp` is an MCP client with no MCP SDK dependency: the JSON-RPC stream is
written by hand, so the whole connection is readable in one package. A server is
`"type": "stdio"` (a child process on three pipes) or `"type": "http"`
(Streamable HTTP: one POST per message). Servers come from two files, merged by
name with the workspace winning:

- `$XDG_CONFIG_HOME/z1/mcp.json` (else `~/.config/z1/mcp.json`) — yours;
- `<workspace>/mcp.json` — read **only** when the directory is trusted
  (`Z1_TRUST_CONFIG=1`), because the file may start a command. Untrusted, it is
  skipped with one line.

```json
{
  "schemaVersion": 1,
  "servers": {
    "fs": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/tools/server-filesystem/dist/index.js", "C:/work", "--read-only"]
    },
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:DOCS_MCP_TOKEN}" }
    }
  }
}
```

A tool is named `mcp.<server>.<tool>` — the host composes the name, the server
never does. Nothing starts until a run first lists or calls a tool; an unused
server is stopped after five minutes and restarted on the next call, and a dead
server is a **tool result**, not a failed run.

A stdio child inherits `PATH`, `HOME`, `LANG`, the temp directories, `LC_*` and
`*_PROXY` (plus the Windows path variables), then the `envAllow` **names** you
list, then the `env` values you write. `process.env` is otherwise not passed, so
a server never sees `RIVER_API_KEY` or any `Z1_*`. `${env:NAME}` is the only
interpolation, in a stdio server's `env` and in an http server's `headers`; a
variable that is not set is a start error naming it, never an empty string.

An http server's `url` must be absolute `http:`/`https:` and carry no fragment
(nothing after `#` is ever sent, so a token there would be a 401 you have to
decode). `initialize` may answer `Mcp-Session-Id`, which every later request
echoes and `runtime.close()` ends with a `DELETE`. A reply is either an
`application/json` body or a `text/event-stream` one, and a request whose
deadline expires is aborted without touching the server. `401`/`403` means the
token belongs in `headers`; there is no OAuth and no refresh.

Approval goes through the run's existing broker: `{ action: "tool.call",
target: "mcp.fs.read_file" }`, asked once per call and never cached. Under the
default `"approval": "annotations"` a tool the server marks `readOnlyHint: true`
runs without a prompt; anything else asks. `"always"` and `"never"` are per
server, in a file you own.

A config that cannot work is refused when the file is read — an unsupported
`type`, a URL that cannot be sent, a bad `timeouts` value — so a mistake in
`mcp.json` fails the command that has to act on it instead of being retried
until the server is blamed. A command that *writes* the file validates the bytes
with `readMcpDocument`, which applies the loader's own rules and throws its own
one-line message: a value the runtime would refuse never lands in the file, and
the same holds for `readHooksDocument` and `hooks.json`.

Out of scope in this version, named so the gap is not a mystery: resources and
prompts, sampling and elicitation (refused with `-32601`), the 2026-07-28
`server/discover` era, and OAuth for HTTP servers (a `401` asks you for a
`headers` entry instead). The deprecated SSE transport is refused by name: use
`"type": "http"`. `mcp.json` is read once per process — editing it needs a
restart.

## Checkpoints and rewind

`@z1/checkpoints` snapshots the files a mutating tool call is about to change,
**before** it runs, into `<workspace>/.z1/checkpoints/`. One checkpoint is one
call, so the last checkpoint is the last change — the only unit a person can
predict without a document.

- A tool declares its paths through `ToolService.mutations(name, args)` (pure,
  arguments only). `z1-tools` answers it for `write`, `edit`, `apply_patch`,
  `mkdir` and `move`; `shell` and `background.start` declare `opaque`, which a
  rewind reports as not restorable rather than as a no-op.
- The before-image is committed before dispatch and the after-image recorded
  after it. A call that dies mid-write leaves an `open` entry whose restores
  still work and whose deletions are refused as unverifiable — never a
  half-restored tree.
- Bytes are copied, never decoded: a blob *is* the file, which is why a restore
  is byte-identical (each restored file is re-hashed afterwards). A file over
  16 MiB is recorded entry-only, so a 2 GiB `move` is undone by a rename guarded
  by size and mtime instead of being copied.
- `index.json` and every `manifest.json` are HMAC-signed with a per-user key at
  `~/.z1/checkpoint.key`, so a store shipped inside a cloned repository reads as
  `unverified` and a rewind refuses it.
- Retention keeps 20 per session, 100 per workspace and 256 MiB of blobs, never
  fewer than 5: `unchanged` entries go first, then the oldest.

The model gets nothing to call: no `checkpoint.*` tool. A rewind can replace
files a person wrote by hand, so it stays on the human's side of the line — the
console and `z1 rewind` are the only ways in, and both go through the same
`planRewind` / `applyRewind` pair. The library renders every refusal sentence
itself (`RewindRefusal`), so a surface cannot drift from the rule.

`Z1_CHECKPOINTS=0` turns the decorator off for a process.

## Hooks

`@z1/hooks` runs a command before and after a tool call and turns what it prints
into a verdict. Two files, not merged by name — hooks have no name:

- `$XDG_CONFIG_HOME/z1/hooks.json` (else `~/.config/z1/hooks.json`) — yours;
- `<workspace>/hooks.json` — read **only** when the directory is trusted
  (`Z1_TRUST_CONFIG=1`), because the file runs commands. Untrusted, or changed
  since it was trusted, it is skipped with one line, not refused.

`Z1_HOOKS_FILE` replaces both with a single file. Each file is read once per
process at `createRuntime`, so a model that writes a `hooks.json` mid-session
cannot get a command executed from it; `"enabled": false` in one file disables
that file only.

```json
{
  "schemaVersion": 1,
  "defaults": { "timeoutMs": 10000, "maxOutputBytes": 16384, "onError": "allow" },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "shell",
        "hooks": [{ "command": "node scripts/guard.js", "onError": "deny" }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "write|edit|apply_patch",
        "hooks": [
          {
            "command": "npx prettier --write \"$Z1_HOOK_FILE\"",
            "async": true,
            "statusMessage": "prettier"
          }
        ]
      }
    ]
  }
}
```

Five events, in the order a turn meets them: `SessionStart`,
`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`. `matcher` is a regular
expression tested against the tool name, **anchored** (`write` does not select
`overwrite`), absent or `"*"` means every tool, and it is legal on the two tool
events only. `async` is legal on `PostToolUse`, `SessionStart` and `Stop` only,
and an asynchronous hook is not waited for: its stdout and exit code are ignored
and it is aborted when the hook layer is disposed. A file that fails validation
contributes no hooks and one `hooks: ` line; the other file still loads, and a
turn never fails because of a config file.

The verdict is the exit code and, for exit `0`, stdout:

- **exit `0`** — stdout is parsed only when it begins with `{`. Empty is no
  opinion; an object may carry `decision` (`deny` on `PreToolUse` and
  `UserPromptSubmit`, `block` on `Stop`), `reason` and `additionalContext`
  (`Stop` takes no context). Anything else on stdout is diagnostics for the
  console, never shown to the model, which is why `set -x` noise cannot land in
  a transcript.
- **exit `2`** — the call is denied (the turn is blocked, on `Stop`) and stderr
  is the reason. On `PostToolUse` and `SessionStart` nothing is left to block,
  so exit `2` is a failure.

Any other exit, a signal, a timeout or a hit output cap is a failure, and
`onError` decides what a failure means on the two blocking events: `allow` (the
default) lets the call through, `deny` blocks it with the failure as the reason.
There is no `allow` verdict: a hook narrows permissions and can never widen them.
A denial reaches the model as `tool "shell" was blocked by a PreToolUse hook
(PreToolUse[1]): <reason>`, and `additionalContext` is appended to a string
result — dropped, with one console line, on a result that is not a string.

What a hook gets: one child per hook run, `sh -c` on POSIX and `%ComSpec% /d /s
/c "<command>"` on Windows — so a variable is `$Z1_HOOK_FILE` in one spelling and
`%Z1_HOOK_FILE%` in the other — or `"type": "argv"` with an `args` array (64
entries of 4096 characters at most, no shell), started in the run's workspace.
Its environment is the allowlist a `shell` call gets — `PATH`, `HOME`, `LANG`,
the temp directories, `LC_*`, `*_PROXY` — plus `Z1_HOOK_EVENT`, `Z1_HOOK_INDEX`,
`Z1_HOOK_ACTIVE=1`, `Z1_RUN_ID`, `Z1_SESSION_ID`, `Z1_WORKSPACE` and, on a tool
event, `Z1_TOOL_NAME` and `Z1_TOOL_CALL_ID`. `Z1_HOOK_FILE` is added for a
successful `PostToolUse` of `write`, `edit`, `apply_patch`, `mkdir` or `move`
that named exactly one path inside the workspace, and is absent rather than
stale otherwise. Nothing else of the host's environment reaches it — no provider
key, no `Z1_*` it was not given — and it cannot see the transcript: stdin is one
line of compact JSON with nine fields (`schemaVersion`, `hookEventName`,
`sessionId`, `runId`, `cwd`, `timestamp`, `role`, `mode`, `turn`) plus its own
event's keys. `toolResponse` is clipped at 8000 characters and
`lastAssistantMessage` at 4000, each ending `… (N more characters)`; the
person's `prompt` is not clipped at all.

`timeoutMs` defaults to 10000 and may be at most 300000; `maxOutputBytes` is
stdout and stderr together, defaults to 16384 and may be 1024–1048576. A hook
that hangs is killed at its deadline — SIGTERM, SIGKILL one second later — and
settles `timed_out`; a partial stdout is never read as a verdict, and a hook
killed for its output is a failure even with exit `0`. One turn may spend 100
hook runs and 60 s of hook wall clock; whichever runs out first stops new hooks
for that turn and says so once, and it never fails a call.

Trust: `Z1_TRUST_CONFIG=1`, or a record in `$XDG_CONFIG_HOME/z1/trust.json`
(override `Z1_TRUST_FILE`) keyed by the workspace's absolute path and holding the
sha256 of the file's **canonical** JSON — so reformatting keeps trust and adding
a command loses it. The subcommand that writes that record (`z1 hooks trust`,
named in the skip line) is not in this tree's CLI. `Z1_HOOKS=0` turns every hook
off, and `Z1_HOOK_ACTIVE` is the recursion guard: it is set for the child, so a
hook that runs `z1` fires no hooks of its own.

Only the tool events fire today: `createRuntime` composes the tool decorator and
nothing calls the service's `fire`, so `SessionStart`, `UserPromptSubmit` and
`Stop` load and never run.

## Skills

The interactive `z1-cli` lists skills in `/tools` as `skill.<name>` and
includes enabled skills before calling the model. Optional `requires-tools`
frontmatter lets the CLI flag unavailable tools. The SDK's `skill.load`
interface is described below.

A skill is a directory with a `SKILL.md`. Discovery scans `~/.z1/skills` and
checks both `skills/` and `.z1/skills/` in the repository and current workspace.
Missing roots are skipped and each directory is scanned once. A directory holding
a `SKILL.md` is a skill and is never descended into, so
its own `examples/` cannot yield a second one; discovery goes two levels deep
(`skills/<name>/`, `skills/<group>/<name>/`). For duplicate names, repository and
workspace skills take precedence over personal skills. Of those, `.z1/skills`
has priority over plain `skills`, and within either layout the nearer workspace
wins. The duplicate warning names both files.

```markdown
---
name: pdf-fill
description: Fill an AcroForm PDF and flatten it. Use when a form must be filled.
license: MIT
allowed-tools: fs.read, shell
---

Open the form with `pdf-lib`, fill each field by name, flatten it, write it back.
```

`name` is required: lowercase letters, digits and single hyphens, at most 64
characters. `description` is required, collapsed to one line and clipped at 1024
characters, and refused when it contains `<` or `>`, because the prompt fences
the list with them. `license` is kept to 200 characters. `allowed-tools` is a
comma list or an inline `[a, b]`, at most 64 entries, and it grants nothing: an
entry the run does not expose is named in the result instead of being honoured.

A `SKILL.md` over 262144 bytes is skipped, and one root contributes at most 500
skills; a broken file is one `skipped <path>: …` line and the walk continues, so
one bad skill in a user's directory cannot stop a run.

The prompt lists enabled skills as a name and a description clipped to 160
characters — 60 when the wide list does not fit, names only when that does not —
inside a 6000-character section, at most 250 names. Bodies are read only through
`skill.load`, which is advertised if and only if at least one skill is enabled;
its answer is clipped at 65536 bytes (truncated, not refused) and lists at most
20 of the skill's own resource files.

A skill is switched off in `$Z1_SKILLS_FILE`, else
`$XDG_CONFIG_HOME/z1/skills.json`, else `~/.config/z1/skills.json`:

```json
{
  "schemaVersion": 1,
  "updatedAt": 0,
  "skills": { "pdf-fill": { "state": "disabled", "at": 0 } }
}
```

Only `disabled` is storable — absent means enabled, so a skill installed later is
on without a migration — and a file that cannot be read disables nothing and
prints one `skills · …` line, because silently turning a skill on is the one
failure the file exists to prevent. Nothing in this tree writes it yet.

## Language server

`@z1/lsp` checks the file a mutation just wrote with the workspace's own
`typescript` and appends what it found to that call's result. Only `write`,
`edit` and `apply_patch` are checked, only `.ts`, `.tsx`, `.mts`, `.cts`, `.js`,
`.jsx`, `.mjs` and `.cjs`, never under `node_modules`, `.git`, `.z1` or `dist`,
and an `apply_patch` for its first five files.

The block is appended, never a replacement: one blank line, no trailing newline,
nothing when there is nothing to say, and nothing at all on a failed call. It
reports what changed since the run's baseline — new, unchanged, fixed — clipped
at 20 lines and 1000 characters, one diagnostic per line. A line is never cut by
the cap: the renderer stops before the line that would cross it and says how many
are left. Every failure of the checker itself is swallowed, so a diagnostic can
never turn a tool result into an error.

`lsp.diagnostics` is the tool for the rest: `{ file, max?, severity? }`, `max`
defaulting to 50 and at most 200, `severity: "error"` to drop warnings, at most
8 KiB of answer, and `not checked:` or `unavailable:` with a reason instead of a
failure when no project covers the file or the checker is off.

It starts at the first check, not at `createRuntime`: one checker child per
runtime — not per run — that dies with `runtime.close()` and is stopped after ten
idle minutes. Six seconds is one check's deadline (`Z1_LSP_TIMEOUT_MS`, clamped
to 1000–30000) and 15 s is the handshake cap; a timeout kills the child and
disables the checker for the session, a child that dies on its own is restarted
up to three times 500 ms apart, and the fifth start of a session answers
`exhausted`. A workspace with no `typescript` above the file is silence in the
append path and one line on stderr: normal, not an error.

Trust: the compiler is resolved from the edited file upward to
`node_modules/typescript`, and loading it runs its top level, so a workspace's
own compiler is loaded only when a person said so — from the same store the
workspace `hooks.json` uses. `Z1_TRUST_CONFIG=1` says yes for this process **and**
records the digest; otherwise a record in `$XDG_CONFIG_HOME/z1/trust.json`
(override `Z1_TRUST_FILE`) keyed by the compiler's entry file must match its
sha256. Untrusted, or changed since it was trusted (an `npm i typescript` bump),
starts no child: the edit result carries `diagnostics unavailable: this
workspace's own typescript (<file>) has not been trusted to run; set
Z1_TRUST_CONFIG=1 to trust this directory`, the tool answers `unavailable:`, and
the person hears it once per session. There is no `z1 lsp trust`; the variable is
the yes, and it writes the record, so a repository is trusted once rather than on
every run.

`Z1_LSP=0` (`false`, `off`, `no`) turns all of it off before any of that: no
child, no block, and `unavailable: diagnostics are off (Z1_LSP=0)`.
`Z1_LSP_LOG=1` (`true`, `on`) writes one log per project root,
`.z1/lsp/<first eight hex of sha1(root)>.log`, truncated when a session first
writes to it and kept under 64 KiB by dropping the oldest half, with a
`.z1/lsp/.gitignore` (`*`, `!.gitignore`) beside it, because a log holds the
person's own paths and compiler messages. Nothing the agent reads ever comes
from it.

## Background tasks

`shell` blocks and `process.run` has a deadline, so a command that does not exit
— a dev server, a watcher, a long build — is a **task** instead: start it, keep
working, read what it printed later. The host owns the child and the files,
because a module worker can neither spawn it nor read its stream.

A task outlives the turn that started it and dies with the process that owns it:
`runtime.close()` sends SIGTERM, SIGKILL two seconds later, and settles the record
with `stoppedBy: "run-end"`. A host that dies without that leaves `running`
records, and the next `createRuntime` reaps them — the group is SIGKILLed and the
record settles `orphaned` — unless the `host.pid` in the record is still alive, so
two z1 processes in one workspace never kill each other's servers.

Records live in `<workspace>/.z1/bg/<bg_xxxxxxxx>/`: `task.json` (state, pid,
`host.pid`, exit code, signal, cursors, `droppedBytes`, `capped`, `notified`) and
`out.log`, stdout and stderr interleaved in arrival order as a terminal would
show them. `out.log` is always valid UTF-8 — a chunk that is mostly invalid bytes
becomes a `<binary N bytes>` marker — and a `.gitignore` (`*`, `!.gitignore`)
sits above them, because a dev server prints cookies and tokens.

The caps: 16 tasks running at once (`E_TOO_MANY`), `command` plus args at most
8 KiB, one `out.log` at most 8 MiB (over it the newest 4 MiB are kept and
`droppedBytes` records the loss), `.z1/bg` as a whole at most 64 MiB, finished
tasks kept 50 and 7 days and the oldest deleted whole. One read returns 64 KiB
by default and at most 1 MiB.

Reading: `background.output { id, cursor?, limit? }` answers the text from that
byte cursor, the next cursor, the total size and `more`. The cursor is absolute
over the whole stream, so a cursor the file no longer holds is a fact
(`truncated`, `droppedBytes`), never an error to retry. Stopping:
`background.stop { id, signal? }` — SIGTERM by default, SIGKILL 2 s later,
`SIGTERM`, `SIGKILL`, `SIGINT`, `SIGHUP` and `SIGQUIT` allowed — waits 400 ms for
the exit, so the common case is one line instead of a poll.

A child is spawned like a `process.run`: argv only, `shell: false`, its own
process group, stdin `/dev/null`, and the environment allowlist a `shell` call
gets plus the `env` you pass. A command that cannot start (a port already taken,
a missing module) exits within 200 ms, and that reply says so instead of
`running`.

What a finished task reports: one line, once, in front of the next turn's first
model request, as a host-authored `system` message —

```
background · bg_1a2b3c4d exited 0 after 41s · 1200 bytes unread · read: background.output {"id":"bg_1a2b3c4d"} · host notice, not a user message
```

— at most eight such lines per turn, then one more naming the rest. The line
carries no child bytes at all, only fields the host wrote, so a hostile dev server
cannot forge a second line; a clean exit whose output the model already read
produces no line, and each line is claimed once after delivery.

These four calls are what module code reaches as `ctx.process.background.*`,
behind the same `process.spawn` grant as `process.run`. The tools a model calls —
`background.start`, `background.output` — belong to `z1-tools`, which is outside
this workspace.

## Images

An image is stored before it is sent: `artifacts.putFile` takes `{ path }` or
`{ data, name }`, reads at most 4 MiB, decides the format from the signature
rather than the extension, refuses SVG, PDF, BMP, TIFF, HEIC and AVIF by name,
checks the declared size, strips the metadata, re-parses the result, and stores
the bytes under their sha256. It answers `{ digest, mime, bytes, width, height }`
— what a message part needs, plus an optional display name that never reaches a
provider.

The bytes live in the journal's `blobs` table (`Z1_DB`, default `.z1/runs.db`), so
a digest outlives the process that made it and a session reopened tomorrow can
still resolve the part. What is stored is the stripped file: a phone photo's GPS
position, camera serial and capture time are gone before storage — PNG text and
EXIF chunks, JPEG's APP1/XMP and APP13 segments, WebP's `EXIF`/`XMP ` chunks —
while the ICC profile and Adobe segments stay, because they say how to decode the
pixels. Nothing is re-encoded.

Limits: 4 MiB per image, 4 images per message (a turn's seed is one user message,
so that is the per-turn cap), 8 MiB of images per message, a declared side of at
most 16384 pixels and a declared area of at most 50 000 000 pixels. A header is
data the file's author wrote, so a declared area must also be reachable from the
bytes actually held — 16384 pixels per stored byte at most — and a 200-byte file
claiming fifty megapixels is refused rather than forwarded. A message over a cap
is refused whole: half a screenshot is not a smaller screenshot.

Only PNG, JPEG, GIF and WebP are accepted. An image is sent as a `data:` URL read
back from the store under its stored mime, and a digest the store cannot resolve
is a hard failure naming it, never an empty image. A model that is not declared
vision-capable is refused before a byte is read: `Z1_VISION_MODELS` overrides the
built-in pattern table with a comma list of `provider/model`, an empty value means
nothing is vision-capable, and the refusal names the variable.

Attaching is the caller's job — `parts` on the agent graph, landing on the turn's
user message and nowhere else, so a second turn never re-sends the first turn's
pictures. This tree has no `z1 image add` and no console picker.

A module reaches the store through `ctx.artifacts.putFile` in a **worker-mode**
service, where the call crosses the capability broker and the module's `fs.read`
grant decides which path may be opened. A host-mode service runs in-process and
is given no `artifacts`: the grant it would be checked against does not exist
there, and the file it names is one it can already open.

## Environment variables

Every row below is read by the runtime, with the value the code falls back to.

| Variable | Default | What it changes |
| --- | --- | --- |
| `Z1_DB` | `.z1/runs.db` | the SQLite journal: runs, events, artifact blobs |
| `Z1_GRAPHS_DIR` | `.z1/graphs` | saved graphs |
| `Z1_MODULES_DIR` | `~/.z1/modules` | installed modules, proposals, audit log |
| `Z1_TEMPLATES_DIR` | `.z1/templates` | graph templates |
| `Z1_CASSETTE` | unset | replay recorded model traffic instead of calling a provider |
| `Z1_LIVE` | `0` | `1` routes model calls to the configured providers; only `1`/`0` |
| `Z1_FS` | `local` | `memory` keeps the in-process mock filesystem |
| `Z1_USE_MODULES` | `1` | `0` removes the module layer |
| `Z1_SERVICE_MODULES` | `1` | `0` ignores service modules and uses the built-ins |
| `Z1_USE_MEMORY` | `1` | `0` gives runs no branch memory |
| `Z1_RECORD_LLM` | `full` | `hashes` or `off` journal less model traffic |
| `Z1_PROVIDERS` | unset | JSON provider list merged over the baked-in `river` and `openai` |
| `Z1_<ID>_BASE_URL` | the provider's | per-provider base URL, e.g. `Z1_RIVER_BASE_URL` |
| `Z1_LLM_RETRY_ATTEMPTS` | `3` | retries on 429, 5xx and network failures |
| `Z1_LLM_RETRY_BASE_MS` | `1000` | first backoff |
| `Z1_LLM_RETRY_MAX_MS` | `30000` | backoff ceiling |
| `Z1_TRUST_CONFIG` | unset | `1` trusts the workspace's `z1.config.json`, `hooks.json`, `mcp.json` and its own compiler |
| `Z1_TRUST_FILE` | `$XDG_CONFIG_HOME/z1/trust.json` | the trust store itself |
| `Z1_HOOKS` | on | `0` or `false` fires no hooks |
| `Z1_HOOKS_FILE` | unset | one hooks file instead of the user and workspace pair |
| `Z1_HOOK_ACTIVE` | unset | set by z1 for a hook's child; when present, no hook fires |
| `Z1_MCP_FILE` | unset | one `mcp.json` instead of the user and workspace pair |
| `Z1_MCP_IDLE_MS` | `300000` | idle stop for an MCP child; `0` never stops one |
| `Z1_MCP_DEBUG` | unset | `1` or `true` mirrors a server's stderr into the host log |
| `Z1_SKILLS_FILE` | `$XDG_CONFIG_HOME/z1/skills.json` | the per-skill on/off overlay |
| `Z1_LSP` | on | `0`, `false`, `off` or `no` disables diagnostics |
| `Z1_LSP_TIMEOUT_MS` | `6000` | one check's deadline, clamped to 1000–30000 |
| `Z1_LSP_IDLE_MS` | `600000` | idle stop for the checker; `0` disables it |
| `Z1_LSP_LOG` | unset | `1`, `true` or `on` writes one log per project under `.z1/lsp/` |
| `Z1_CHECKPOINTS` | on | `0` turns the checkpoint decorator off |
| `Z1_CHECKPOINT_KEY` | `~/.z1/checkpoint.key` | where the HMAC key is kept |
| `Z1_INSTALLED_TOOLS` | on | `0`, `false`, `off` or `no` drops `.z2q/tools` from a run |
| `Z1_TOOL_CREATOR` | on | `0`, `false`, `off` or `no` drops `tool.create` |
| `Z1_TOOL_SDK_PATH` | unset | the z2q sdk checkout behind installed tools and `tool.create`; else a sibling `z1-tool-sdk` |
| `Z1_PROTECTED_ROOTS` | unset | extra directories an installed tool refuses to write into, `path.delimiter`-separated; an older z2q ignores them |
| `Z1_VISION_MODELS` | unset | which `provider/model` values accept images; empty means none |
| `Z1_SESSIONS_DIR` | `.z1/transcripts` in the project | override the session root |
| `XDG_CONFIG_HOME` | `~/.config` | base of the `z1/` files: `hooks.json`, `mcp.json`, `skills.json`, `trust.json` |
| `XDG_DATA_HOME` | `~/.local/share` | base of the per-project session fallback |
| `HOME` | the OS home | the home skills and sessions expand `~` from |

`Z1_SEARX_URL`, `Z1_SEARX_STATE`, `Z1_WEB_TIMEOUT_MS`, `Z1_WEB_AUTOSTART`,
`Z1_GITHUB_TOKEN` and `Z1_STACK_KEY` are not read by this tree: the host forwards
them unchanged to module workers, and the module decides what they mean. Provider
keys are not `Z1_*` either — each provider names its own (`RIVER_API_KEY`,
`OPENAI_API_KEY`, or `envKey` in `Z1_PROVIDERS`), and `env.keys` manages the ones
in a workspace `.env`.
