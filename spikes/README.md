# Spikes

Throwaway experiments that check the design's assumptions against the real Obsidian
CLI, the editor, and CodeMirror before the server is built. The code here is not the
product: nothing under `src/` imports it. What matters is each `FINDINGS.md`.

Run on 2026-12-21 against Obsidian 1.15.1 (installer 1.14.4), macOS 26.7, Node 20.20.

| # | Question | Result | Findings |
|---|----------|--------|----------|
| 01 | Can a stdio MCP server wrap the CLI's read commands? | Works, and connects when registered at user scope. The CLI client hangs on about 1 call in 400, so the runner must never wait on process exit alone. | [01-read-mcp](01-read-mcp/FINDINGS.md) |
| 02 | Does the fixed compare-and-swap `eval` snippet return its envelope, and does a stale base leave the file untouched? | Yes to both. The snippet must be one async IIFE, and its stdout also carries captured console output. | [02-eval-compare-and-swap](02-eval-compare-and-swap/FINDINGS.md) |
| 03 | Is `read` byte-exact without a trailing newline and with CRLF? | CRLF yes. No trailing newline: **no**, `read` appends one. Read the base with a fixed `eval` instead. | [03-read-byte-exact](03-read-byte-exact/FINDINGS.md) |
| 04 | Is `vault.process` safe on a note open with unsaved typing? | Yes when the edit and the typing don't overlap. Two sharp edges when they do. | [04-open-note-unsaved-typing](04-open-note-unsaved-typing/FINDINGS.md) |
| 05 | How does `processFrontMatter` output differ from the `yaml` library's? | Both rewrite lines they were not asked to touch. A line splice does not. Use the splice for approved and staged notes alike. | [05-frontmatter-formatting](05-frontmatter-formatting/FINDINGS.md) |
| 06 | Does `@codemirror/merge`'s unified view work from one vendored bundle, with per-chunk accept/reject and an editable document? | Yes, under a strict CSP. The default diff settings must be overridden. | [06-codemirror-merge](06-codemirror-merge/FINDINGS.md) |
| 07 | Do the registered server's tools appear and work in a real Claude Code session, and do they prompt? | Yes, and they need permission until an allow rule names the server. Tool schemas load on demand, and a note over Claude Code's output cap is diverted to a file instead of being returned. | [07-registered-server](07-registered-server/FINDINGS.md) |
| 08 | What does `move` do, which links are rewritten, and how does the MCP learn what was rewritten? | Every link form is rewritten, and the rewriting is done when the call returns. But the CLI's `move` guesses what `to=` means, and with the link setting off it opens a dialog and blocks. A fixed `eval` snippet around `renameFile` is the better backing. | [08-move-link-rewriting](08-move-link-rewriting/FINDINGS.md) |
| 09 | Does the `open-and-dirty` guard on overwrites work, and what about a replace over the line being typed on? | The guard works, also with two panes and with the dirty flag missing. But a multi-line replace over the typed line loses the typing just like an overwrite, and a retry of a refused overwrite always ends in `stale`. | [09-overwrite-guard](09-overwrite-guard/FINDINGS.md) |
| 10 | Can the server tell "Obsidian not running" from "CLI not enabled" from "vault not open" at startup? | Yes: one `connect` to the CLI's socket and one `vault info=name` call. With the CLI off, Obsidian still answers and says so. A call that names a closed vault opens it, and a vault that is still loading answers `Command "vault" not found` for a moment. | [10-startup-detection](10-startup-detection/FINDINGS.md) |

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
   an existing note therefore refuses while the note has unsaved typing. (04; spike 09
   showed that a retry after the autosave always ends in `stale`, so the refusal goes
   back to Claude at once.)
7. **Set `diffConfig` on the merge view.** With the package default, any note over
   about 32 KB shows as one chunk. (06)
8. **Keep `read_note` results under Claude Code's MCP output cap,** with paging or a
   size limit. Above the cap, Claude Code saves the whole note to a file in its own
   project folder and tells the model to read that with the built-in tools. (07)
9. **Trim what the read tools return.** `search:context` gives one entry per match with
   the whole line, and a paragraph is one line, so drop repeated lines and cut long
   ones. Cap `get_backlinks`. (07)
10. **Do not rely on tool descriptions being in context.** Claude Code loads MCP tool
    schemas on demand. Put what Claude must know up front into the server's MCP
    `instructions` and the `CLAUDE.md` policy. (07)
11. **Back `move_note` with a fixed `eval` snippet around `fileManager.renameFile`,**
    not with the CLI's `move`. The snippet checks the link setting and the destination
    in the app, creates the folder, and returns the list of rewritten files through a
    result file. (08)
12. **Check "Automatically update internal links" in the app before every move.** With
    it off, a move of a note that has backlinks opens a dialog in the Obsidian window,
    the call never returns, and every later move queues behind it. A startup check alone
    is not enough. (08)
13. **Never re-run a move whose outcome is unknown.** A move is not idempotent, and a
    killed client says nothing about whether it happened. Read the result file, or
    check both paths. (08)
14. **The overwrite guard must look at every open view of the note and test the type of
    `view.dirty`.** The flag is set only in the pane that was typed in, and a missing
    field reads as "clean" to a plain truth test. (09)
15. **Unsaved typing is also lost when a replace rewrites the typed line together with
    its neighbours,** not only on a whole-note overwrite. A guard that compares the
    edit's lines with the lines that have unsaved changes covers both. (09)
16. **Do not retry a refused overwrite.** Once the dirty flag clears, the typing is on
    disk and the base is stale. (09)
17. **"Cannot reach Obsidian" is the one CLI failure that is not in-band.** The client
    prints it on stderr and exits with code 1. It cannot start Obsidian, and it waits for
    ever on a socket that accepts and stays silent, so the startup check needs its own
    short timeout. (10)
18. **"CLI not enabled" is an in-band answer from the app,** which keeps listening while
    the setting is off. Any command can return it, at any time. (10)
19. **Retry on `Error: Command "…" not found`.** A vault that is still loading answers
    that way: for about a second after Obsidian starts, and after a call has opened a
    closed vault. A call that names a known, closed vault opens it. (10)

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
node spikes/07-registered-server/run.mjs <folder> <note> <query>   # starts headless Claude Code sessions, about $1
node spikes/08-move-link-rewriting/run.mjs          # switches the link-update setting and restores it; opens dialogs briefly
node spikes/09-overwrite-guard/run.mjs              # opens and closes notes; about five minutes
node spikes/10-startup-detection/run.mjs simulate   # needs no Obsidian: fake sockets under a temp HOME
node spikes/10-startup-detection/run.mjs probe      # the startup check, once, in the current state
node spikes/10-startup-detection/run.mjs watch      # records while a person quits or reconfigures Obsidian
```

Spike 07 is the exception to the scratch-vault rule: it calls the read-only tools of
the server registered at user scope, in whatever vault that points at. Its arguments
name a folder, a note and a search term there.

`OBSIDIAN_BIN` overrides the CLI path (default: the binary inside
`/Applications/Obsidian.app`). `CHROME_BIN` overrides the browser for spike 06.

Spike 02's case-collision check assumes `os.tmpdir()` is on a case-insensitive volume,
which is the macOS default.

## Not covered

- **Moves beyond a single note with up to 300 backlinks:** a backlinking file that
  cannot be written, moving a folder or an attachment, link formats other than
  shortest-path wikilinks, and Notor's `add_alias` option. (08)
- **How long a large vault stays in the "still loading" state** after Obsidian starts
  or after a call opens it. Only the small scratch vault was watched (1.2 s). (10)
- **A human typing.** Spikes 04, 08 and 09 simulate typing with editor transactions
  (04 also with browser input events). None covers IME composition or a held-down key.
- **Unsaved typing outside a markdown tab:** a note edited inside a canvas card, a
  hover popup, or a pop-out window. The dirty guard was not tested there. (09)
