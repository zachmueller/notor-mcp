# notor-mcp

A TypeScript/Node stdio MCP server for Claude Code that maintains one Obsidian vault
through the official Obsidian CLI. Writes under `autoApprovePaths` apply right away.
All other writes are staged into per-note overlays and confirmed by the user in a
local browser review.

The **design note is the source of truth** for behaviour and decisions. Its location
(outside this repo) is in `CLAUDE.local.md`. Read it before starting a step. When a
decision changes during implementation, update the note instead of letting the code
and the note drift apart.

## Commands

- `npm run build`: compile `src/` to `dist/` (tsc, ESM, NodeNext)
- `npm test`: vitest (`*.test.ts` next to the code)
- `npm run typecheck`
- `NOTOR_SMOKE_VAULT=<scratch> npm run smoke`: the built server against the real CLI
  in a scratch vault (run `npm run build` first; see "Testing against Obsidian")

## The registered server runs this checkout

Claude Code starts `dist/index.js` from the main checkout, at user scope, in every
session and with no permission prompt. So a build here is live against the real vault
at the next session start. Build unfinished work (write tools that are not done) in a
git worktree, and build in the main checkout only what is ready for the real vault.

## Invariants (don't break these)

- **stdout belongs to the MCP protocol.** Log to stderr only. A stray `console.log`
  corrupts the JSON-RPC stream.
- **All vault access goes through the `VaultBackend` interface.** The Obsidian CLI
  implementation is the only real one. Gate, overlay, merge, and review logic are
  tested against the in-memory fake.
- **Obsidian CLI errors are in-band:** `Error: …` or a plain sentence on stdout, with
  exit code 0. Never trust the exit code. There is one exception: when Obsidian is not
  running, the client prints `The CLI is unable to find Obsidian. …` on **stderr** and
  exits with code **1**, so the runner keeps stderr and the exit code for that case
  only. `eval` snippets return a JSON envelope `{ok, error}`, and any output that isn't
  valid JSON counts as a failure.
- **Never wait on the CLI process exiting.** About 1 call in 400 prints its answer and
  then hangs, ignoring `SIGTERM`. Bound every call, kill with `SIGKILL`, and judge
  completeness from the output.
- **An `eval` snippet is one async IIFE expression,** and its envelope comes back
  through a result temp file. `eval` stdout also carries captured console output
  (including other sessions' CLI arguments), so never parse its first line and never
  put raw eval stdout into a tool result.
- **The compare-and-swap base is read with `app.vault.adapter.read` through a fixed
  `eval`,** never with the CLI's `read` (it appends a newline) or `vault.read` (it
  strips a BOM).
- **`eval` payloads are fixed and parameterised.** They are never built from model input.
  The only interpolated values are JSON-encoded literals (a temp-file path and a gated
  vault-relative path). Content goes through temp files in `os.tmpdir()`, never inside
  the vault, and they are removed in `finally`.
- **The path gate runs on one canonical vault-relative path,** computed before any check
  (see "Path normalisation" in the design note). Exclusions win over approvals.
  Prefixes match on path segments, case-insensitively.
- **Use absolute binaries.** The MCP inherits Claude Code's `PATH`. Use `obsidianBin`
  from config, and spawn the review process with `process.execPath`, `detached: true`,
  `stdio: "ignore"`, then `unref()`.
- **Review server:** bind to `127.0.0.1` only, require the per-process token, and check
  the `Host` header.

## Spikes

`spikes/` holds the experiments that checked the design against the real CLI, editor,
and CodeMirror, each with a `FINDINGS.md`. Start at `spikes/README.md`. Read the
relevant findings before building the part of the backend they cover. Spike code is
throwaway: port ideas from it, don't import it from `src/`.

## Testing against Obsidian

Experiments with `eval`, writes, and moves run against a **scratch test vault** opened
in Obsidian (pass `vault=<scratch>`), never against the real vault. Automated tests
use the fake backend and never need Obsidian. The one test that does need it is
`scripts/smoke-test.mjs`: it refuses to run without `NOTOR_SMOKE_VAULT`, keeps
everything inside a `notor-mcp-spike/` folder of that vault, and deletes the folder
when it is done.

## Public repo hygiene

This repo is public. Committed files, fixtures, and examples must not contain real
vault names, personal paths, or note content. Use placeholders such as
`~/vault` and `my-vault`. Personal context lives in the gitignored `CLAUDE.local.md`.

## Reusing Notor code

Port from [Notor](https://github.com/zachmueller/notor) by copying, not by adding a
dependency. Notor is an Obsidian plugin, so strip any `obsidian` imports. Credit the
source file in a header comment.

- Tool names, schemas, and descriptions: `src/extensions/builtin-tool-scaffolds/*.ts`
  (`read-note`, `search-vault`, `list-vault`, `read-frontmatter`, `get-backlinks`,
  `get-outlinks`, `write-note`, `replace-in-note`, `update-frontmatter`, `move-note`)
- The lenient matcher behind `replace_in_note`: follow it from `replace-in-note.ts`
- Path-prefix scoping: `src/settings/path-scoping.ts`

## Style

ESM with `.js` extensions in relative imports, tabs for indentation (see
`.editorconfig`), strict TypeScript, and no default exports.
