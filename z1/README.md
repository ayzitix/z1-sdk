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

`@z1/mcp` is a stdio MCP client with no MCP SDK dependency: the JSON-RPC stream
is written by hand, so the whole connection is readable in one package. Servers
come from two files, merged by name with the workspace winning:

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
    }
  }
}
```

A tool is named `mcp.<server>.<tool>` — the host composes the name, the server
never does. Nothing spawns until a run first lists or calls a tool; an unused
child is stopped after five minutes and restarted on the next call, and a dead
server is a **tool result**, not a failed run.

A child inherits `PATH`, `HOME`, `LANG`, the temp directories, `LC_*` and
`*_PROXY` (plus the Windows path variables), then the `envAllow` **names** you
list, then the `env` values you write. `process.env` is otherwise not passed, so
a server never sees `RIVER_API_KEY` or any `Z1_*`; use `${env:NAME}` in `env` or
`headers` to pass one deliberately.

Approval goes through the run's existing broker: `{ action: "tool.call",
target: "mcp.fs.read_file" }`, asked once per call and never cached. Under the
default `"approval": "annotations"` a tool the server marks `readOnlyHint: true`
runs without a prompt; anything else asks. `"always"` and `"never"` are per
server, in a file you own.

Out of scope in this version, named so the gap is not a mystery: resources and
prompts, sampling and elicitation (refused with `-32601`), the 2026-07-28
`server/discover` era, OAuth for HTTP servers, and the deprecated SSE transport.
`mcp.json` is read once per process — editing it needs a restart.

## Checkpoints and rewind

`@z1/checkpoints` snapshots the files a mutating tool call is about to change,
**before** it runs, into `<workspace>/.z1/checkpoints/`. One checkpoint is one
call, so the last checkpoint is the last change — the only unit a person can
predict without a document.

- A tool declares its paths through `ToolService.mutations(name, args)` (pure,
  arguments only). `z1-tools` answers it for `write`, `edit`, `apply_patch`,
  `mkdir` and `move`; `shell` and `process.start` declare `opaque`, which a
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
