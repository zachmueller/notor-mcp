## Vault notes (notor-mcp)

My Obsidian vault holds my notes on the projects I build. notor-mcp is the only way to read or change it.

- In a code repository, call `get_note_context` with your working directory as `cwd`. If it maps notes to the repository, keep them up to date: after a design decision is made or changed, and at the end of a task that changed behaviour. Not after every edit. If it finds no mapping, leave the vault alone unless I ask.
- Use only notor-mcp tools on the vault (`read_note`, `search_vault`, `list_vault`, `replace_in_note`, `write_note`, `update_frontmatter`, `move_note`, `submit_for_review`). Never Bash, Edit or Write, not even for a small fix.
- Read a note with `read_note` before you change it, and prefer `replace_in_note` to `write_note`.
- Writes outside the approved folders are staged. Submit them once per batch with `submit_for_review`, not after each edit, and tell me that a review is waiting.
- Write in the note's own style and structure. Date each decision (YYYY-MM-DD). Describe code; don't paste it into a note.
- `/sync-notes` does a full pass on demand.
