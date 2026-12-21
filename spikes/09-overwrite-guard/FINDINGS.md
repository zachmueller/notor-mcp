# Spike 09: the `open-and-dirty` guard on overwrites

**Question.** Spike 04 found that a whole-note overwrite drops unsaved typing in an open
editor. The design answers with a guard in the overwrite snippet: refuse with
`open-and-dirty` while the note has unsaved typing, and report a missing `view.dirty`
field instead of treating the note as clean. Does that guard work, also with the note
open in two panes? And what happens to the case spike 04 left open: a `replace_in_note`
that replaces a large region containing the line being typed on?

**Answer.** The guard works as decided: 32 of 32 checks pass (`run.mjs`). Three results
go beyond it:

1. **The MCP's retry of a refused overwrite cannot succeed after real typing.** The flag
   only clears once the autosave has written the typing, and then the base is stale.
2. **A multi-line replace can lose typing silently, like an overwrite.** When the edit
   rewrites or removes the typed line together with its neighbours, the typed text is
   gone (6 of 11 scenarios). The design expected "kept but possibly misplaced".
3. **In a note with CRLF line endings the loss goes the other way.** With unsaved typing
   anywhere in the note, the editor does not take the MCP's edit in, and its autosave
   writes the edit away.

Part C tests one rule that covers the overwrite, the multi-line replace and the CRLF
case in a single snippet.

## Part A: the guard as decided

`OVERWRITE` in `run.mjs` is the apply snippet of spike 02 plus the guard.

| Test | Result |
|------|--------|
| Note not open | Applied. |
| Open, nothing unsaved | Applied, and the editor shows the new note. |
| Open with unsaved typing | `open-and-dirty` in 15 ms. Nothing written. The typing is saved by the autosave as usual. |
| `view.dirty` missing (field deleted from the view for the test) | `dirty-flag-missing`. Nothing written, the typing is still in the editor. |
| Same note in two panes, both clean | Applied. |
| Two panes, typing in the second | `open-and-dirty`. |
| Two panes, typing in the first | `open-and-dirty`. No typing from either pane was lost. |
| Reading view, nothing unsaved | Applied. |

What the port has to keep:

- **Look at every view of the note.** Typing in one pane shows up in the other pane's
  editor at once, but **only the pane that was typed in has `dirty` set**. A guard that
  inspects the first matching view misses typing in the second. The snippet collects
  the views with `app.workspace.iterateAllLeaves`.
- **Test the field's type, not its truth.** With the field missing, the one-line check
  from spike 04 (`… && l.view.dirty`) evaluates to false and calls the note clean. The
  snippet returns `dirty-flag-missing` unless `typeof view.dirty === "boolean"`.
- **Run the guard twice:** once up front, and again inside the `vault.process` callback,
  which Obsidian calls after reading the file and right before writing. That shrinks
  the gap between check and write to the write itself.
- **`dirty` is a property of each open view,** not of a prototype. With no note open
  there is nothing to inspect, so a startup check cannot verify the field in general.
  The per-call check in the snippet is the real protection.

Measured along the way:

- **Obsidian saves within 2 s of the first unsaved keystroke, and again every 2 s while
  typing continues.** With a key every 0.3 s the saves came at 2.0, 4.1 and 6.2 s. The
  flag is clear from each save until the next keystroke. So unsaved typing is never
  older than about 2 s, and the flag is not set without a break while someone types.
  (Spike 04 said "2 seconds after the last change". It is the first.) After a single
  keystroke the save came at 2.0 s in most runs and at 1.5 s in some: the timer does
  not restart on a keystroke, so one that was already running still counts.
- An overwrite repeated for 6 s of continuous typing was never applied: all 20 attempts
  were refused. One that falls into the gap after a save meets a changed file and is
  `stale`.
- Switching to reading view saves at once and clears the flag, so that is not a way
  around the guard.
- A guarded overwrite of an open note takes 15 to 20 ms (median of 10).

### A documented signal next to the undocumented flag

`view.dirty` is not in Obsidian's API. `view.getViewData()` is. Comparing that buffer
with the file (line endings normalised) agreed with the flag in 7 of 9 states:

| State | `dirty` | buffer differs from file |
|-------|---------|--------------------------|
| clean | false | false |
| typed | true | true |
| after the autosave | false | false |
| two panes, typed in pane 2: pane 1 | false | **true** |
| two panes, typed in pane 2: pane 2 | true | true |
| CRLF note, clean / typed / after the autosave | false / true / false | false / true / false |
| typed and deleted again | true | **false** |

The two differences are both harmless: the buffer comparison sees the typing from every
pane, and it does not fire when the typing has been undone. It could stand in for the
flag if a future Obsidian drops `dirty`, instead of refusing every overwrite of an open
note. Part C does exactly that.

## The retry never ends in success

The design has the MCP retry a refused overwrite for a few seconds. Repeating the same
overwrite every 250 ms after typing gave:

```
open-and-dirty   at 19 ms
stale            at 2008 ms
```

The flag clears because the autosave has just written the typing to disk. From that
moment the file differs from the base Claude's content was built on, and an overwrite is
never retried on a new base. The only run that ended in `ok` was the one where the typing
had been deleted again before the autosave.

So the wait buys nothing for an overwrite. It can return `open-and-dirty` at once, or
wait and then report `stale`. Either way Claude has to read the note again.

## Part B: a replace that covers the line being typed on

The unguarded apply, as `replace_in_note` uses it. The note has eight lines of prose in a
row. The user types on the fourth of them and the edit lands before the autosave.

| | Edit | Typed text |
|---|------|------------|
| B1 | all eight lines reworded | **lost** |
| B2 | seven lines reworded, the typed line left as it was | kept |
| B3 | all eight lines lightly edited | kept |
| B4 | all eight lines deleted | **lost** |
| B5 | eight lines replaced by a two-line summary | **lost** |
| B6 | as B1, typing in the middle of the line | **lost** |
| B7 | as B1, a whole new line typed inside the region | **lost** |
| B8 | everything below the title replaced | **lost** |
| B9 | only the typed line reworded beyond recognition | kept |
| B10 | only the typed line reworded, half its words kept | kept |
| B11 | only the typed line deleted | kept, attached to the line above |

In every scenario the apply returned `ok`, all of the MCP's lines were intact, and the
editor and the file agreed afterwards. Nothing signals the loss.

The pattern: Obsidian re-applies the unsaved typing as a patch that needs some of its
surroundings to still be there. If the typed line survives in recognisable form (B2,
B3), or its neighbours do (B9 to B11), the typing is kept. If the edit takes the line
and its neighbours away together, there is nothing to attach it to.

This narrows spike 04's conclusion. Its overlap cases were one-line edits, which
matches B9 to B11. "Nothing is lost" holds for one-line edits, not for a rewrite of a
paragraph block or a section.

### CRLF notes lose the edit instead

| Note | Result |
|------|--------|
| CRLF, typing on line 1, edit on line 4 | The edit reaches the disk. The editor keeps its own text, and **its autosave writes the edit away**. The note is also saved with LF endings. |
| CRLF, open and clean | The edit is taken in as usual. |
| LF, typing on line 1, edit on line 4 | Both survive (spike 04). |

The MCP has reported `ok` by then, so this loss is silent too. Any typing in a CRLF note
converts it to LF on the next save, and so does switching the note to reading view, so
such notes do not stay CRLF once touched in Obsidian. The real vault used for the earlier spikes has none.

## Part C: one rule for every content write

`APPLY_GUARDED` in `run.mjs` was written as a candidate and has since been chosen (see
the end of this file). It is the plain apply with this check inside the `vault.process`
callback:

- Work out the range of lines the edit replaces (common prefix and suffix of `base` and
  `next`).
- For each open view with unsaved typing, work out the range of lines that differ
  between the file and the view's buffer.
- If the two ranges overlap or touch, return `open-and-dirty`.
- If the file has CRLF line endings and any view has unsaved typing, return
  `open-and-dirty`.
- A view has unsaved typing when its `dirty` flag says so. **If the view has no boolean
  `dirty`, the buffer comparison decides instead** (the buffer differs from the file,
  line endings normalised), and the result carries `dirtyFlag: "missing"`.

| Test | Result |
|------|--------|
| All 11 scenarios of part B | Refused. File untouched, typing saved by the autosave. |
| Typing on line 2, edit on line 4 | Applied, both survive. |
| Typing on line 4, two lines inserted after line 1 | Applied, both survive. |
| Typing in the body, frontmatter line changed | Applied, both survive. |
| Typing on line 2, edit on line 3 | Refused (touching lines count). |
| Whole-note overwrite, note clean | Applied. |
| Whole-note overwrite, unsaved typing | Refused. |
| CRLF note, unsaved typing anywhere | Refused. |
| CRLF note, open and clean | Applied, line endings kept. |
| Flag missing, typing on the edited line | Refused through the buffer comparison; result marked `dirtyFlag: "missing"`. |
| Flag missing, whole-note overwrite with unsaved typing | Refused, marked. |
| Flag missing, nothing unsaved | Applied, marked. |

The flag was removed from the view for those three tests, as in part A. That also
changes how Obsidian itself treats the view, so they check the snippet's decision only.
What Obsidian does with an edit that is let through next to unsaved typing, in a
version without the flag, cannot be simulated.

A whole-note overwrite is simply the widest edit, so this rule contains the guard of
part A. One snippet would serve `write_note`, `replace_in_note` and
`update_frontmatter`.

What the MCP would do with the refusal on a `replace_in_note`: wait until the flag
clears, then take the normal `stale` path (read again, run the matcher again). After the
autosave the old text matched in 0 of the 11 scenarios, so Claude gets "not found", reads
the note again, and sees what was typed.

The cost: an edit on or next to the lines being typed on waits for the next autosave,
which is at most 2 s away even during continuous typing. Edits elsewhere in the note are
not held back.

## What this changes

1. **The overwrite guard is confirmed,** with three details for the port: every view of
   the note, a type test on the field, and the check repeated inside the callback.
2. **The startup check cannot verify `view.dirty`** unless a note happens to be open.
   The snippet's own check does that job.
3. **Drop the retry loop for refused overwrites,** or keep the wait only to report
   `stale` in one step. (Proposed.)
4. **Guard more than overwrites.** A multi-line replace over the typed line loses typing
   the same way. The line-overlap rule of part C is one way to do it. (Proposed. This
   revisits "overwrites only".)
5. **CRLF notes need the guard for any write while dirty.** Rare, and covered by the same
   rule. (Proposed.)

## Decided afterwards

On 2026-12-21, with these results:

- **One guarded apply for every content write:** the line-overlap rule of part C.
- **No retry of a refused overwrite.** `open-and-dirty` goes back to Claude at once. For
  `replace_in_note` and `update_frontmatter` the server waits for the autosave and takes
  the `stale` path.
- **A missing `view.dirty` falls back to the buffer comparison,** as part C now does,
  instead of the `dirty-flag-missing` refusal of part A.

`OVERWRITE` (part A) stays in `run.mjs` as the record of the guard as first decided.
`APPLY_GUARDED` is the one to port.

## Not covered

- **A human typing.** Typing was simulated with editor transactions, as in spike 04. IME
  composition and a held-down key are untested.
- **A keystroke in the last few milliseconds,** between the check inside the callback
  and the write reaching the disk. The window cannot be hit on purpose.
- **Editors that are not markdown tabs:** a note edited inside a canvas card or a hover
  popup. The guard does not see those.
- **Pop-out windows.** `iterateAllLeaves` includes them, but none was opened here.
- **Scattered unsaved edits.** The candidate takes one range from the first to the last
  changed line, so typing at the top and the bottom of a note blocks every edit until
  the autosave.
- **Obsidian Sync** writing at the same moment.

## Running it

```sh
NOTOR_SPIKE_VAULT=<scratch> node spikes/09-overwrite-guard/run.mjs
```

It opens and closes notes in the scratch vault's window, including one split pane, and
takes about five minutes because every scenario waits for an autosave.
