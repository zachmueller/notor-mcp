# notor-mcp

An MCP server that lets [Claude Code](https://claude.com/claude-code) keep an
[Obsidian](https://obsidian.md) vault up to date while it works, with a human
review step for anything outside the folders you trust it with.

> **Status:** early development. Nothing here works yet.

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

## Development

```sh
npm install
npm run build      # tsc -> dist/
npm test           # vitest
npm run typecheck
```

The design's assumptions about the Obsidian CLI and the review UI were checked in
[`spikes/`](spikes/README.md) before any of the server was written.

## License

[MIT](LICENSE)
