# Spike 02: the fixed compare-and-swap `eval` snippet

**Question.** Does the fixed `eval` snippet return its JSON envelope, and does a stale
base inside `vault.process` leave the file untouched?

**Answer.** Yes to both: 26 of 26 checks pass (`run.mjs`). The apply path in the design
works as planned. Four details of `eval` and of path handling need to go into the
implementation.

## What was confirmed

- **Envelope.** The snippet returns `{ok:true}`, `{ok:false,error:"stale"}`,
  `{ok:false,error:"not-found"}` or `{ok:false,error:"exists"}`. A snippet with a syntax
  error and an unknown vault both produce output that does not parse as an envelope.
- **Stale base leaves the file alone.** Content and mtime are unchanged, whether the
  callback returns the current text or throws. A later apply on the same file still
  works after a throw.
- **Returning `cur` is the better stale path.** It needs no exception to cross
  `vault.process`, and `process` does not write when the content is unchanged. The
  snippet in `run.mjs` sets a flag and returns `cur`.
- **Atomic.** Of 8 concurrent applies with the same base, exactly 1 wins and 7 report
  `stale`.
- **Byte-exact writes.** No trailing newline, CRLF, Unicode, quotes with `$&` and
  `${x}`, and a 1 MB note all land exactly as given.
- **Create.** `vault.create` into a new nested folder works once the snippet creates
  the folder. Creating over an existing note is refused with `exists`.
- **Temp files.** The snippet removes its input file in `finally`. None were left in
  `os.tmpdir()` after any run.
- **Speed.** A small apply takes 12 ms (median of 10).
- **Argument size.** A 200 KB `code=` argument is accepted, so the snippets are nowhere
  near a limit. Content still goes through temp files.

## Findings that change the implementation

### 1. A snippet must be one async IIFE expression

`eval` allows top-level `await` and `return` only when the code contains no async
function of its own:

| Code | Result |
|------|--------|
| `const x = await 1; return x` | `=> 1` |
| `return 5` | `Error: Illegal return statement` |
| `const v = await (async () => 1)(); return v` | `Error: Illegal return statement` |
| `(async () => { return 7 })()` | `=> 7` |

The last form always works: the CLI awaits the promise and prints its value. Write every
snippet that way and never depend on the automatic wrapping.

Output shapes: `=> <value>` on success (a string is printed raw, an object is
pretty-printed over several lines, `undefined` prints `(no output)`), `Error: <message>`
on a throw. So the snippet should return `JSON.stringify(envelope)`, which gives one
line.

### 2. `eval` stdout is not just the result

While a snippet runs, `eval` captures the app's console and prints it **before** the
`=> …` line. That includes Obsidian's own log line for every other CLI call that arrives
in the meantime:

```
Received CLI command ["file","path=some/other/note.md"]
from the snippet
=> {"ok":true}
```

Consequences:

- **A parser that expects `=> ` at the start fails under concurrency.** Two Claude
  sessions, or a session and a review process, are enough.
- **Do not put raw eval stdout into a tool result or an error message.** It can contain
  another session's paths and search queries, and whatever any plugin logs.
- Content never shows up there, because it travels in temp files. That part of the
  design holds up well.

**Recommendation: return the envelope through a result file.** The snippet already gets
a temp path. Give it a second one, have it write the envelope there (write to
`<out>.part`, then rename), and have the MCP read that file. This is immune to console
noise and to stdout being cut short when a hung CLI client is killed (spike 01).
`run.mjs` does this and also checks that the last stdout line agrees. If stdout is
parsed at all, only the **last** line counts.

### 3. The base must come from `adapter.read`, not `vault.read`

`vault.process` hands its callback what `adapter.read` returns. `vault.read` and
`vault.cachedRead` strip a leading BOM, so for a BOM file a base taken with `vault.read`
is reported stale every time. A base taken with `adapter.read` applies, and the BOM is
kept. See spike 03 for the read side.

### 4. Path case must be resolved before the CLI is called

On a case-insensitive volume (checked through a folder linked in from `os.tmpdir()`):

- `read path=…/NOTE.md` for an existing `note.md` answers `Error: File … not found`.
  The CLI matches `path=` exactly against Obsidian's index.
- `app.vault.getAbstractFileByPath` is exact too.
  `app.vault.getAbstractFileByPathInsensitive` finds the note and returns its real path.
- `vault.create` with a path that differs only in case throws `File already exists.`,
  so nothing is clobbered. The create snippet checks with the insensitive lookup first
  and returns a clean `exists`.

So path canonicalisation needs one more step than the design lists: after the gate has
matched case-insensitively, resolve the path to the case Obsidian has indexed, and use
that for every CLI call and overlay key.

### 5. Never use the CLI's `create` for "must not exist"

`create path=…` without `overwrite` does not fail on a collision. It picks a new name
(`Created: …/NoTe 1.md`). The design already creates through `eval`. This is the reason
to keep it that way.

## Reference snippet

`APPLY` and `CREATE` in `run.mjs` are the shape to port. The only substituted value is
one JSON literal `{tmp, out, path}`.
