---
description: Bring the vault notes for this repository up to date with this session (notor-mcp)
argument-hint: "[optional focus: a topic or a note]"
---

Update my vault notes for this repository with what happened in this session. Focus: $ARGUMENTS (if empty, the whole session).

1. Call `get_note_context` with your working directory as `cwd`. If it finds no mapping, say so and stop: ask me which note to use, don't guess.
2. Go over this session: design decisions made or changed, behaviour that changed, open questions settled or raised, next steps done or added. Leave out what the notes already say.
3. Read each note you will change with `read_note`, every part of it you change (long notes come in parts). For a mapped folder, pick the notes the changes belong in.
4. Change them section by section with `replace_in_note`, in each note's own style: dated entries, and a decision that was replaced marked as replaced rather than deleted. Use `write_note` only for a new note.
5. If anything was staged, call `submit_for_review` once at the end, and tell me that the review is waiting.
6. End with a short summary: what was applied in the approved folders, what is waiting for my review, and what you left out and why.

Use only notor-mcp tools on the vault: never Bash, Edit or Write.
