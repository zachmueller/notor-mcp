# Spikes

Throwaway experiments that check the design's assumptions against the real Obsidian
CLI, the editor, and CodeMirror before the server is built. The code here is not the
product: nothing under `src/` imports it. What matters is each `FINDINGS.md`.

Run on 2026-12-21 against Obsidian 1.15.1 (installer 1.14.4), macOS 26.7, Node 20.20.

| # | Question | Result | Findings |
|---|----------|--------|----------|
| 01 | Can a stdio MCP server wrap the CLI's read commands? | Works. The CLI client hangs on about 1 call in 400, so the runner must never wait on process exit alone. **User-scope registration not done yet.** | [01-read-mcp](01-read-mcp/FINDINGS.md) |
| 02 | Does the fixed compare-and-swap `eval` snippet return its envelope, and does a stale base leave the file untouched? | Yes to both. The snippet must be one async IIFE, and its stdout also carries captured console output. | [02-eval-compare-and-swap](02-eval-compare-and-swap/FINDINGS.md) |
| 03 | Is `read` byte-exact without a trailing newline and with CRLF? | CRLF yes. No trailing newline: **no**, `read` appends one. Read the base with a fixed `eval` instead. | [03-read-byte-exact](03-read-byte-exact/FINDINGS.md) |
| 04 | Is `vault.process` safe on a note open with unsaved typing? | Yes when the edit and the typing don't overlap. Two sharp edges when they do. | [04-open-note-unsaved-typing](04-open-note-unsaved-typing/FINDINGS.md) |
| 05 | How does `processFrontMatter` output differ from the `yaml` library's? | Both rewrite lines they were not asked to touch. A line splice does not. Use the splice for approved and staged notes alike. | [05-frontmatter-formatting](05-frontmatter-formatting/FINDINGS.md) |
| 06 | Does `@codemirror/merge`'s unified view work from one vendored bundle, with per-chunk accept/reject and an editable document? | Yes, under a strict CSP. The default diff settings must be overridden. | [06-codemirror-merge](06-codemirror-merge/FINDINGS.md) |

## What the spikes change in the design

These are the points where the design note's plan did not survive contact. Each is
explained in the linked findings.

1. **Never wait on the CLI process exiting.** Kill with `SIGKILL` once its output is
   complete or a timeout passes. `SIGTERM` is ignored by a hung client. (01)
2. **Read the compare-and-swap base with `adapter.read` through a fixed `eval`,** not
   with `read`. `read` adds a final newline to notes that have none. (03)
3. **Every `eval` snippet is a single async IIFE expression,** and its envelope is read
   from a result file (or at least from the last stdout line), never from the first
   line. (02)
4. **Resolve the path's real case before any CLI call.** `path=` is matched exactly
   against Obsidian's index, even on a case-insensitive volume. (02)
5. **Do not use `processFrontMatter`.** Edit frontmatter in the MCP with a line splice
   and apply it through the same compare-and-swap as every other write. (05)
6. **A whole-note overwrite drops unsaved typing** in an open editor. `write_note` on
   an existing note therefore refuses while the note has unsaved typing, and retries
   after the autosave. (04)
7. **Set `diffConfig` on the merge view.** With the package default, any note over
   about 32 KB shows as one chunk. (06)

## Running them

All spikes except 06 talk to a running Obsidian. They only ever write inside a
`notor-mcp-spike/` folder of a **scratch vault**, and delete that folder when done.
There is no default vault: the scripts refuse to run without `NOTOR_SPIKE_VAULT`.

```sh
export NOTOR_SPIKE_VAULT=<scratch>     # a disposable vault that is open in Obsidian

node spikes/01-read-mcp/smoke-test.mjs
node spikes/02-eval-compare-and-swap/run.mjs
node spikes/03-read-byte-exact/run.mjs
node spikes/04-open-note-unsaved-typing/run.mjs    # opens and closes notes in the scratch vault's window
node spikes/05-frontmatter-formatting/run.mjs
node spikes/06-codemirror-merge/build.mjs && node spikes/06-codemirror-merge/run.mjs   # needs Chrome, not Obsidian
```

`OBSIDIAN_BIN` overrides the CLI path (default: the binary inside
`/Applications/Obsidian.app`). `CHROME_BIN` overrides the browser for spike 06.

Spike 02's case-collision check assumes `os.tmpdir()` is on a case-insensitive volume,
which is the macOS default.

## Not covered

- **`move` and link rewriting** (step 7 of the plan). One thing was seen in passing:
  `move` refuses a rename that only changes case (`Error: Destination file already exists!`).
- **Startup detection of "Obsidian not running" versus "CLI not enabled".** That needs
  Obsidian to be quit. A candidate signal for the second: `obsidian.json` in Obsidian's
  application-support folder contains `"cli": true` when the CLI is switched on.
- **A human typing.** Spike 04 simulates typing with editor transactions and with
  browser input events. It does not cover IME composition or a held-down key.
