# `@z1/lsp` — diagnostics for the edit you just made

One child process per workspace holds a `ts.LanguageService` per project, built
from **the workspace's own `typescript`**. A successful `write`, `edit` or
`apply_patch` of a TypeScript file gets the compiler's verdict appended to its
result, and `lsp.diagnostics` asks about one file on demand.

Not an LSP client, on purpose:

- The common case must work with nothing installed. `typescript-language-server`
  is not a dependency of any z1 repository; the `typescript` package is present in
  every project that has a `tsconfig.json`, and it is the compiler the project
  already builds with.
- The diagnostics a model reads must be the ones `npx tsc -b` would produce. A
  separately installed server owns its own bundled compiler, and when the two
  disagree the agent and the gate disagree — a failure nobody can debug.
- The cost is bounded and measured: about 1.45 s for the first check of a project
  per runtime, about 245 ms per edit after that, and a 6 s deadline on every one.

## What a run sees

The result stays one string, and the module's bytes are untouched:

```
edited src/a.ts (1 replacement)

diagnostics: 1 in src/a.ts (1 error)
✖ 1:7 TS2322 Type 'string' is not assignable to type 'number'.
```

Four shapes, and silence for everything else:

| Situation | What is appended |
| --- | --- |
| first check of this file in this run | `diagnostics: <n> in <file> (<counts>)`, then at most 20 lines |
| nothing moved | `diagnostics: <n> in <file> — unchanged` |
| something was fixed | `diagnostics: 0 new in <file> (<k> fixed)` |
| something is new | `diagnostics: <k> new in <file> (<n> total)`, then the new lines |
| a clean file, a `.md` edit, a `no change`, a failed call | nothing at all |

A block is at most 20 diagnostic lines and 1 000 characters, header and footer
included; what does not fit is counted in the footer rather than cut. Severity
order is error, warning, suggestion, info, then line, column, code and message, so
equal inputs always render equal bytes. Dedupe is on
`severity|line|col|code|message`.

Checked calls are `write`, `edit` and `apply_patch`, at most five files per patch,
and only for `.ts/.tsx/.mts/.cts` plus project-included JavaScript. A file outside
the workspace, in the session store, or under `node_modules`, `.git`, `.z1` or
`dist` is dropped without a word.

## `lsp.diagnostics`

```
lsp.diagnostics: src/a.ts — 3 problems (3 errors) · 245 ms
✖ 12:5 TS2322 Type 'string' is not assignable to type 'number'.
```

`file` is required, `max` caps the lines (default 50, at most 200) and
`severity: "error"` drops warnings. Every "nothing can serve this file" is an
answer rather than a failure — `not checked: no TypeScript project covers this
file …`, `unavailable: this workspace has no typescript …`, `unavailable: the
checker exited (code 3) …`. A bad argument is the only thing that throws.

## Lifecycle

| Event | What happens |
| --- | --- |
| first check | spawn, wait for `{ready:true}` (15 s cap) |
| idle 10 min | SIGTERM, 1 s, SIGKILL; the next check starts a new child |
| the child dies | one line in the edit result, one `z1: [warn]` for the person; restart on the next check, at most 3 times, 500 ms apart |
| a check misses the deadline | the child is killed and the engine is off for the session: a hang that already cost 6 s does not get three more tries |
| `runtime.close()` | `{op:'dispose'}`, 200 ms, SIGTERM, 1 s, SIGKILL, untracked |

**Not** stopped at run end: a chat session is many turns, and a cold start on the
first edit of every turn is the cost of the other choice. The baseline map *is*
per run, and dies with the decorator.

## Switches

| Variable | Meaning |
| --- | --- |
| `Z1_LSP=0` | no child, no block; the tool answers `unavailable: diagnostics are off (Z1_LSP=0)` |
| `Z1_LSP_TIMEOUT_MS` | per-check deadline, default 6 000, clamped 1 000–30 000 |
| `Z1_LSP_IDLE_MS` | idle stop, default 600 000; `0` disables it |
| `Z1_LSP_LOG=1` | append a bounded record to `.z1/lsp/checker.log` (64 KiB, truncated at start) |

## Files

`types.ts` is the seam (`DiagnosticsEngine`: `check`, `status`, `dispose`), and a
second engine implements those three and nothing else in this package changes.
`worker.ts` is the child (project discovery, one `LanguageService` per project,
LRU 4). `stdio.ts` owns the process, `worker-client.ts` the protocol,
`engine.ts` the policy, `service.ts` the decorator and the tool, and `render.ts`
the four block shapes. Every sentence the model reads lives in `errors.ts`.
