# notor-mcp

An MCP server that lets [Claude Code](https://claude.com/claude-code) keep an
[Obsidian](https://obsidian.md) vault up to date while it works, with a human
review step for anything outside the folders you trust it with.

> **Status:** early development. The read tools work (`read_note`, `search_vault`,
> `list_vault`, `read_frontmatter`, `get_backlinks`, `get_outlinks`). Nothing writes
> to the vault yet: the write tools, staging and the review page are not built.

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
  "autoApprovePaths": ["ai/"],         // writes here will apply at once
  "excludePaths": []                   // folders the server acts as if do not exist
}
```

Register it in Claude Code with:

```sh
claude mcp add --scope user notor-mcp -- node /path/to/notor-mcp/dist/index.js
```

## Development

```sh
npm install
npm run build      # tsc -> dist/
npm test           # vitest
npm run typecheck
NOTOR_SMOKE_VAULT=<scratch> npm run smoke   # the built server against the real CLI
```

`npm test` needs no Obsidian: it runs against an in-memory vault. The smoke test does.
It needs a disposable vault that is open in Obsidian, works only inside a
`notor-mcp-spike/` folder there, and deletes that folder afterwards.

The design's assumptions about the Obsidian CLI and the review UI were checked in
[`spikes/`](spikes/README.md) before any of the server was written.

## License

[MIT](LICENSE)
