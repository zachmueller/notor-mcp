# Spike 08: `move` and link rewriting

**Question.** The design backs `move_note` with the CLI's `move path= to=` and relies
on Obsidian rewriting links across the vault. What does `move` print, what does `to=`
mean, which links are rewritten, what happens with *Automatically update internal
links* off, when is the rewriting finished, how does the MCP learn which files were
rewritten, and what if the CLI client hangs mid-move?

**Answer.** Link rewriting works as the design needs: every link form is rewritten,
also in a folder symlinked in from outside the vault and in notes open with unsaved
typing, and it is finished when the call returns. The CLI's `move` command is the weak
part. Its `to=` is guessed from the file extension, it cannot see the link setting, and
with that setting off it opens a dialog in the Obsidian window and blocks every later
move. A fixed `eval` snippet around `fileManager.renameFile` avoids all of that and
also returns the list of rewritten files. 62 of 62 checks pass (`run.mjs`).

## 1. What `move` prints, and what `to=` means

Success prints `Moved: <old path> -> <new path>`. The rule for `to=` is: **a last
segment with a dot in it is a full path, anything else is a folder.** The folder is
never checked.

| `to=` | Result |
|-------|--------|
| existing folder, with or without a trailing `/` | moved into it, name kept |
| full path ending in `.md` | moved and renamed |
| full path, destination exists | `Error: Destination file already exists!`, nothing changed |
| full path, folder missing | `Error: ENOENT: … rename '<absolute vault path>/…' -> '…'`. The folder is not created, and the message prints the vault's location on disk |
| no extension, no such folder | read as a folder: the same `ENOENT` |
| `Note v1.2` (a name with a dot, no `.md`) | read as a full path: **the note is renamed to `Note v1.2` and is no longer a note** |
| `G.txt` | the note becomes a `.txt` file |
| an existing folder named `dir.v2` | `Error: Destination file already exists!` |
| the note's own path | `Moved: X -> X`, nothing happens |
| `../outside.md` | `Error: Path "../outside.md" is outside the vault.` |
| `/abs/outside.md` | read as vault-relative, not refused |
| a path that differs only in case | `Error: Destination file already exists!` (on a case-insensitive volume) |

Other errors: `Error: File "…" not found.` for a missing source,
`Error: "…" is a folder, not a file.` for a folder. All arrive on stdout with exit
code 0, like every other CLI error.

So a caller must always pass a complete path ending in `.md`, must create the folder
first, and must not show the error text to anyone who should not see absolute paths.

## 2. Which links are rewritten (setting on)

All of them. Obsidian also normalises each link it touches to the vault's link format
(here: shortest path). The note `Target` was moved to another folder as `New Name`.

| Link form | Before | After |
|-----------|--------|-------|
| frontmatter property | `related: "[[Target]]"` | `related: "[[New Name]]"` |
| wikilink | `[[Target]]` | `[[New Name]]` |
| wikilink with path | `[[folder/Target]]` | `[[New Name]]` |
| alias | `[[Target\|shown text]]` | `[[New Name\|shown text]]` |
| heading link | `[[Target#Section]]` | `[[New Name#Section]]` |
| heading link with alias | `[[Target#Section\|sec]]` | `[[New Name#Section\|sec]]` |
| block link | `[[Target#^blk]]` | `[[New Name#^blk]]` |
| embed | `![[Target]]` | `![[New Name]]` |
| embed of a heading | `![[Target#Section]]` | `![[New Name#Section]]` |
| markdown link | `[text](Target.md)` | `[text](New%20Name.md)` |
| markdown link with path | `[text](folder/Target.md)` | `[text](New%20Name.md)` |
| markdown link to a heading | `[text](Target.md#Section)` | `[text](New%20Name.md#Section)` |
| markdown link without `.md` | `[text](Target)` | `[text](New%20Name.md)` |
| markdown link in angle brackets | `[text](<Target.md>)` | `[text](<New Name.md>)` |
| wikilink in another case | `[[TARGET]]` | `[[New Name]]` |
| relative markdown link from another folder | `[rel](../Target.md)` | `[rel](New%20Name.md)` |
| inline code, fenced code, plain mention | unchanged | unchanged |

Three things to know:

- **A rewrite can change more than the name.** A path-style link becomes a shortest-path
  link, and a markdown link gains its `.md`. The diff in a backlinking note is the
  whole link, not only the note name.
- **Links inside the moved note are not rewritten** when it changes folder. They still
  resolve, because Obsidian looks a bare name up across the vault.
- **A move that keeps the name rewrites nothing** under the shortest-path format. The
  links were never path-dependent.

## 3. With "Automatically update internal links" off

A note with no backlinks moves normally. A note **with** backlinks does this:

1. The file is renamed at once.
2. Obsidian opens a dialog in its window: *Update links. Do you want to update
   internal links that link to this file? This will affect 2 links in 1 file.* with the
   buttons *Always update*, *Just once*, *Do not update*.
3. **The CLI call does not return** until someone clicks. Meanwhile the note is at its
   new path and the links still point at the old one.
4. **Every later move queues behind the dialog**, from any session, including moves of
   notes without backlinks. They print nothing.
5. Killing a waiting CLI client does not cancel its move. Once the dialog is answered,
   the queued moves run anyway.

*Just once* rewrites the links, *Do not update* leaves them dangling. Neither changes
the setting. `fileManager.renameFile` called from an `eval` opens the same dialog.
`vault.rename` never asks and never rewrites.

The design refuses moves when the setting is off, and checks it at startup. That check
is not enough on its own: the setting can change while the server runs, and the price of
missing it is a modal dialog in the user's Obsidian and a blocked move queue. **The
setting has to be checked in the app, immediately before each rename.** The CLI's `move`
cannot do that. A snippet can, and the one in `run.mjs` answers `links-setting-off` in
about 20 ms without opening anything.

## 4. When the rewriting is finished

For notes: **before the call returns.** In the measured move, Obsidian's `rename` event
came 13 ms after the call started, the two `modify` events at 16 and 18 ms, and the CLI
returned at 19 ms. The rewritten text was on disk when the CLI returned. The promise of
`fileManager.renameFile` behaves the same way.

- **Scale.** A note with 300 backlinking notes moved in 2.0 s through the CLI, about
  7 ms per rewritten file, and all 300 were rewritten on return. The runner's timeout
  for a move has to allow for that.
- **Canvas files are the exception.** A canvas with a file node for the note is
  re-serialised during the rename but only gets the new path about half a second
  **after** the move has returned.

## 5. Getting the list of rewritten files

- **Before the move,** `backlinks path= format=json` named exactly the files that were
  then modified. That includes a note that links only from its frontmatter, a note that
  only embeds, and a canvas. The same set is in `app.metadataCache.resolvedLinks`.
- **During the move,** the snippet reads that set in the app right before the rename,
  reads each file's content before and after, and returns the files whose content
  changed. It also listens for `modify` events while the rename runs and reports any
  file outside the set. In every run the two agreed and the extra list was empty.

So the full list is available without guessing. The CLI's `move` prints none of it; with
the CLI the MCP would have to ask for backlinks in a separate call beforehand and trust
that nothing changed in between.

## 6. A backlinking note in a symlinked folder

A note in a folder linked in from outside the vault is listed as a backlink and is
rewritten. The change lands in the real file outside the vault. The reported path is the
vault-relative one, and `fs.realpath` on it gives the file's true location, which is
what the change log needs for files that live in another repository.

## 7. Notes that are open with unsaved typing

| Scenario | Outcome |
|----------|---------|
| The **moved** note is open and dirty | The tab follows the note. The typing stays in the editor and is saved at the new path. Nothing reappears at the old path. |
| A **backlinking** note is open and dirty, typing on another line | Link rewritten on disk at once, typing kept, both on disk after the autosave. |
| Typing on the **same line** as the link | Same: link rewritten, typed text kept in place. |
| The same through the CLI's `move` | Same. |

No typing was lost in any of them.

## 8. A CLI client that hangs or dies mid-move

The move runs in Obsidian, not in the client. Killing the client at 12 moments between
0 and 20 ms after starting it:

- Each time, the move had either **not happened at all** or **happened completely**,
  links included. There was no half-done state.
- **The client's output does not tell which.** In one run the move happened 4 times but
  the client had printed `Moved:` only once.
- **A move is not idempotent.** Running it again after it had already happened answers
  `Error: File "…" not found.`
- Killing the client 300 ms into the 300-backlink move changed nothing: Obsidian
  finished all 300 rewrites.

Recovery therefore never re-runs blindly:

- With the **snippet**, the result file is written by Obsidian, not by the client. It
  agreed with the vault in 12 of 12 killed runs and also arrived after the kill in the
  300-backlink case. The MCP waits for the file, bounded, and reads the outcome and the
  rewritten list from it.
- **Without a result** (the CLI's `move`, or a snippet that never started), one `eval`
  over both paths decides: source present and destination absent means it did not
  happen and may be run again; source absent and destination present means it
  happened; anything else is reported, not repaired.

## 9. CLI `move` or a fixed `eval` snippet?

| | CLI `move path= to=` | Fixed snippet around `fileManager.renameFile` |
|---|---|---|
| Link rewriting | Obsidian's | The same code path |
| Link setting off | Dialog in the app, call blocks, later moves queue | Checked in the app first: `links-setting-off` |
| Destination exists | Refused | Refused, also under another case (`exists`) |
| Destination folder missing | Raw `ENOENT` with absolute paths | Folder created |
| Destination without `.md` | Guessed; the note can lose its extension | The path is used as given |
| Same path | Reports `Moved` | `same-path` |
| Case-only rename | Refused with a misleading message | Refused as `case-only` |
| List of rewritten files | Not available | Returned |
| Outcome after a client hang | Unknown without a second call | In the result file |
| Speed (no backlinks) | about 15 ms | about 20 ms |

**Recommendation: back `move_note` with the snippet.** It is the same kind of fixed,
parameterised payload as the apply and create snippets, with one JSON literal
`{out, from, to}` spliced in. `MOVE` in `run.mjs` is the shape to port.

A bare `renameFile` cannot do a case-only rename either (`Destination file already
exists!`), so that stays refused.

## What this changes in the design

1. **Back `move_note` with a fixed `eval` snippet instead of the CLI's `move`.**
2. **Check the link setting inside that snippet on every move.** The startup check
   stays as an early warning only.
3. **The change log's list of rewritten files comes from the snippet's result,** with
   `fs.realpath` for files under symlinked folders. For a staged move, the review page
   shows the backlink set as it is when the page opens. It can differ from what is
   rewritten at confirm.
4. **Never re-run a move whose outcome is unknown.** Read the result file, or check
   both paths.
5. **Canvas files get their new path after the move returns.** The change log can list
   them, but their content at that moment is not final.
6. **Rewrites in backlinking notes change link style, not only the name.** The review
   page and the change log should not promise a name-only diff.
7. **Allow for about 7 ms per backlinking file** in the runner's timeout.

## Not covered

- **Notor's `add_alias` option.** It appends the old name to the note's `aliases` with
  `processFrontMatter`, which the design avoids (spike 05). If the option is ported, it
  has to go through the line splice as a second write.
- **The *Always update* button.** It was never clicked, because it changes the setting.
- **A backlinking file that cannot be written** (read-only, or in a repository checked
  out read-only). Whether the move then stops half-way is not known.
- **Link formats other than shortest-path wikilinks,** which is what both vaults use.
- **More than 300 backlinks,** moving a folder, moving an attachment, and Obsidian Sync
  writing at the same moment.
- **A human typing.** As in spike 04, typing was simulated with editor transactions.
- **Obsidian quitting while a move is rewriting.**

## Running it

```sh
NOTOR_SPIKE_VAULT=<scratch> node spikes/08-move-link-rewriting/run.mjs
```

The script switches *Automatically update internal links* off and on in the scratch
vault and restores the original value at the end. With it off, each test move opens the
dialog in the scratch vault's window for a second or two; the script answers it with
*Do not update* or *Just once*. Run time is about 90 seconds.
