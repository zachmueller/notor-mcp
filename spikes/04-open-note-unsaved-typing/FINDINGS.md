# Spike 04: applying an edit to a note that is open with unsaved typing

**Question.** Auto-applied edits will often hit a note that is open in the editor,
sometimes mid-sentence. Does `vault.process` lose the unsaved keystrokes, or get
overwritten by the editor's next autosave?

**Answer.** Neither, as long as the edit and the typing are in different places. Obsidian
merges the change on disk into the dirty editor buffer, and the next autosave writes
both. Where they overlap, or where the whole note is replaced, there are two sharp
edges.

## How it was tested

`run.mjs` opens a note in the scratch vault's window, types without waiting for the
autosave, applies the compare-and-swap snippet from spike 02, and records the editor
buffer and the file both right after the apply and after the autosave.

Typing is simulated two ways, with the same outcome:

- `editor.replaceRange`, a CodeMirror transaction. It marks the view dirty and schedules
  the autosave exactly as a keystroke does.
- CDP `Input.insertText` through the CLI's `dev:cdp`, which enters through the browser's
  input path.

Background facts measured first:

- The editor autosaves about **2 seconds** after the first unsaved change, and again
  every 2 seconds while typing continues (measured in spike 09; this line used to say
  "after the last change").
- While the editor is dirty, `adapter.read`, `vault.read` and `vault.cachedRead` all
  return the **file on disk**, without the unsaved typing.

## Results

| | Scenario | Outcome |
|---|----------|---------|
| A | Open, nothing unsaved | Editor shows the edit at once. |
| B | Typing on line 2, MCP edit on line 4 | **Both survive.** Disk has the MCP edit at once; the autosave adds the typing. Cursor stays put. |
| C | Typing on line 4, MCP inserts two lines above | **Both survive.** The cursor moves down with its line. |
| D | Type, apply, type again before the autosave | **All three survive.** |
| E1 | Typing and MCP edit on the same short line | MCP edit wins the line. The typed text is kept but **lands on the next line** (`line 3 TYPED`). |
| E2 | Typing at the end of a paragraph the MCP rewrites | **Both survive, in the right place:** the rewritten sentence followed by the typed words. |
| F | Typing, then the MCP overwrites the whole note | Note is the new content. **The typing is gone, silently.** |
| G | Same as B, typing through CDP input events | Both survive. |
| H | MCP reads its base, the typing autosaves, then the MCP applies | Refused as `stale`. File untouched. |
| I | Note in reading view; MCP edit; switch to the editor and type | Both survive. |
| J | Typing in the body, `processFrontMatter` changes a property | Both survive. |

The editor and the file agreed after the autosave in every scenario.

## What this means for the design

1. **The apply path is safe for the common case.** A `replace_in_note` on a note that is
   open and being typed in does not lose keystrokes when it touches a different part of
   the note.

2. **`stale` on a note that is being edited is correct, and rare if the base is fresh.**
   The base comes from disk, and the disk changes each time an autosave lands (H). How
   often that bites depends on how old the base is. If the MCP reads the base at the
   start of the tool call and applies about 25 ms later, an autosave has to land in that
   gap: roughly 1 edit in 100 while the user is typing. A base kept from an earlier
   `read_note` would go stale on almost every autosave, so never reuse one. For an
   immediate `replace_in_note`, reading again and re-running the matcher a bounded
   number of times turns the remaining cases into successes. A whole-note overwrite must
   not be retried that way: it would replace content Claude has not seen.

3. **Overlap can misplace typed text (E1).** Obsidian re-applies the unsaved typing as a
   fuzzy patch. With distinctive prose it lands correctly (E2). With short, repetitive
   lines (list items, table rows) it can attach to a neighbouring line. Nothing is lost,
   and it only happens when the MCP rewrites the exact line being typed on within the
   2-second autosave window. Accept, and name it in the risks.

4. **A whole-note overwrite discards unsaved typing (F).** There is nothing for the
   typing to attach to. This is the one real data-loss path, and it applies to
   `write_note` on an existing note under an approved path. Options, cheapest first:
   - Say so in the tool description, and steer Claude to `replace_in_note` for existing
     notes.
   - Have the overwrite snippet check whether the note is open with `view.dirty` set and
     return `{ok:false, error:"open-and-dirty"}`, so the MCP can retry after the
     autosave. The check is one line in the same fixed snippet:
     `app.workspace.getLeavesOfType('markdown').some(l => l.view.file?.path === A.path && l.view.dirty)`.

   The second is recommended. The dirty flag clears about 2 seconds after the last
   keystroke, so a short retry succeeds unless the user is typing continuously, and
   then refusing is the right answer.

   *Tested later in [spike 09](../09-overwrite-guard/FINDINGS.md):* the guard works, but
   the retry does not succeed. When the flag clears, the typing has just been saved and
   the base is stale.

5. **Reading view is not a special case (I).** The hidden editor buffer is stale while
   the note is in reading view, but it is reloaded on the switch back and does not
   overwrite the edit.

## Limits of this spike

Typing was simulated, not done by a person. Not covered: IME composition, a key held
down across the apply, the same note open in two panes, and Obsidian Sync writing at the
same moment. A few minutes of ordinary use with real edits under an approved path is
still worth doing once writes work end to end.

The `dev:cdp` command attaches a debugger to the Obsidian window and leaves it attached.
The script detaches it again with `dev:debug off` when it finishes. It is used here for
input events only. The backend must not use any `dev:*` command.
