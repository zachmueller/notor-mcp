# notor-mcp

An MCP server that lets [Claude Code](https://claude.com/claude-code) keep an
[Obsidian](https://obsidian.md) vault up to date while it works, with a human
review step for anything outside the folders you trust it with.

> **Status:** early development. The read tools work (`read_note`, `search_vault`,
> `list_vault`, `read_frontmatter`, `get_backlinks`, `get_outlinks`), and so do the
> write tools (`write_note`, `replace_in_note`, `update_frontmatter`). Writes outside
> approved paths are staged, `submit_for_review` opens a bare-bones review page that
> merges a note changed on disk since staging, and `get_review_result` reports what the
> user confirmed. `list_staged` and `discard_staged` list and drop staged edits and
> pending reviews. `move_note` moves a note at once when it and its new path are both
> under approved paths, and stages any other move for the same review, where each move
> can be kept or rejected on its own; Obsidian rewrites the links to a moved note across
> the vault. The page takes a comment per note and one for the whole review, and
> `get_review_result` returns them. `get_note_context` finds the notes the config maps
> to the repository Claude works in (`repoNotes`; a worktree maps like its checkout).

## Idea

- **Vault tools:** read, search, list, frontmatter, backlinks/outlinks, write,
  replace, move. The tool names and schemas follow
  [Notor](https://github.com/zachmueller/notor), so Claude sees the same tools in both.
- **Approved paths apply immediately.** Writes under configured folders
  (default `ai/`) are applied as soon as the tool is called.
- **Everything else is staged.** Writes outside approved paths go into a per-note
  overlay. Claude submits the overlay as a batch, and a local browser review
  (CodeMirror merge view) lets you accept or reject each chunk, edit inline, and
  confirm before anything is written.
- **Obsidian-native.** Vault access goes through the official
  [Obsidian CLI](https://obsidian.md/help/cli), so link resolution, the metadata
  cache, and link-updating moves match the app. Obsidian must be running.
- **Change log, no commits.** Every applied write is appended to a local JSONL
  change log. Version control stays in your own workflow.

## Requirements

- macOS, Node.js 20+
- Obsidian 1.12.7+ with *Settings → General → Command line interface* enabled

## Configuration

The server reads `~/.notor-mcp/config.json`, or the file named by `--config <path>` or
`NOTOR_MCP_CONFIG`. Only `vault` is required. Comments are allowed.

```jsonc
{
  "vault": "my-vault",                 // the vault's name as Obsidian shows it
  "obsidianBin": "/Applications/Obsidian.app/Contents/MacOS/obsidian-cli",
  "autoApprovePaths": ["ai/"],         // writes here apply at once; elsewhere they are staged
  "excludePaths": [],                  // folders the server acts as if do not exist
  "repoNotes": {                       // for get_note_context: repo (or a folder of repos) -> notes
    "~/code/my-project": ["ai/my-project/", "ai/My project design.md"]
  },
  "changeLog": "~/.notor-mcp/changes.jsonl",
  "reviewsDir": "~/.notor-mcp/reviews",
  "review": { "openBrowser": true }    // open the review page when a batch is submitted
}
```

A submitted batch is saved as `<reviewsDir>/<id>.json` and served by a separate
process on `127.0.0.1`. `notor-mcp review <id>` (that is,
`node dist/index.js review <id>`) serves a pending review again.

A `repoNotes` key matches a repository's root or a folder above it, so one key for a
workspace folder covers every repository inside it, and a git worktree maps like its
main checkout.

## Claude Code setup

Register the server at user scope:

```sh
claude mcp add --scope user notor-mcp -- node /path/to/notor-mcp/dist/index.js
```

In `~/.claude/settings.json`, let its tools run without a prompt, and deny Claude Code's
built-in file edits on the vault, so notor-mcp is the only way to change it:

```jsonc
{
  "permissions": {
    "allow": ["mcp__notor-mcp"],
    "deny": ["Edit(//absolute/path/to/my-vault/**)"]
  }
}
```

Then copy the two files in [`claude/`](claude/):

- [`claude/CLAUDE-snippet.md`](claude/CLAUDE-snippet.md) into `~/.claude/CLAUDE.md`: when
  to keep the notes up to date, and how.
- [`claude/commands/sync-notes.md`](claude/commands/sync-notes.md) into
  `~/.claude/commands/`: `/sync-notes [focus]` brings the notes of the current
  repository up to date with the session.

## Development

```sh
npm install
npm run build      # tsc -> dist/
npm test           # vitest
npm run typecheck
NOTOR_SMOKE_VAULT=<scratch> npm run smoke   # the built server against the real CLI
npm run build:review-bundle                 # after a CodeMirror upgrade only
```

The review page (`review-ui/`) has no build step. Its one bundled script,
`review-ui/review-bundle.js`, is committed and only needs rebuilding when CodeMirror
is upgraded.

`npm test` needs no Obsidian: it runs against an in-memory vault. The smoke test does.
It needs a disposable vault that is open in Obsidian, works only inside a
`notor-mcp-spike/` folder there, and deletes that folder afterwards.

The design's assumptions about the Obsidian CLI and the review UI were checked in
[`spikes/`](spikes/README.md) before any of the server was written.

## License

[MIT](LICENSE)
