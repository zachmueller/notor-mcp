# Spike 01: a minimal read-only MCP server over the CLI

**Question.** Can a stdio MCP server wrap three or four of the CLI's read commands and
be registered at user scope in Claude Code?

**Answer.** The server works. It was driven over stdio by the MCP SDK client with a
bare `PATH`, 12 of 12 checks passing. It has **not** been registered at user scope yet
(see the end). The CLI turned out to have one serious reliability problem that the
backend must be built around.

- `server.mjs`: `read_note`, `search_vault`, `list_vault`, `get_backlinks`. No gate, no
  excludes, no overlay.
- `smoke-test.mjs`: starts the server as a child process and calls every tool against
  fixture notes in the scratch vault.

## Findings

### 1. The CLI client sometimes never exits

About 1 call in 400 hangs: 13 of 6,000 sequential `file path=…` calls, and 6 to 9 per
3,000 calls in the smoke test.

- The hung process has **already printed its complete answer**. It then blocks forever:
  the main thread waits on a reader thread that is stuck in `read()`.
- It **ignores `SIGTERM`**. Only `SIGKILL` ends it.
- Obsidian itself stays responsive, and the next call works.
- It happens with stdin as a pipe and with stdin closed alike.

Node's `execFile` with a `timeout` sends `SIGTERM` by default, so its callback never
fires and the tool call hangs until the MCP client gives up. That is how this was found.

**What the backend must do** (`cliRaw` in `../lib/obsidian.mjs` does this, and the smoke
test's 1,500 `read_note` calls all returned the right content with it):

- Never wait on the exit alone. Once stdout has been quiet for a short time after the
  first output (1 s here), or after an overall timeout with no output, `SIGKILL` the
  process and use what was printed.
- Decide completeness from the output, not from the exit. JSON either parses or it
  doesn't. For `eval`, read the envelope from a result file (spike 02).
- For a write whose outcome is unknown (killed with no envelope), read the note again
  and compare. Never assume either way.

### 2. Latency is not a concern

One CLI call takes about 8 ms (median over 6,000 calls, p99 15 ms). A `read_note` tool
call that makes two CLI calls takes 15 ms median, 28 ms at p99. A recovered hang costs
the 1 s quiet period.

### 3. Failures are in-band, and not all of them start with `Error:`

Every one of these arrives on stdout with exit code 0:

| Situation | stdout |
|-----------|--------|
| Missing file, folder passed as file, unknown command | `Error: …` |
| Unknown vault name | `Vault not found.` |
| `search` / `search:context` with no hits (even with `format=json`) | `No matches found.` |
| `backlinks format=json` with none | `No backlinks found.` |
| `properties format=json` on a note without frontmatter | `No frontmatter found.` |
| `files folder=<missing>` | nothing at all (same as an empty folder) |
| `folders folder=<missing>` | `Error: Folder "…" not found.` |

So the backend needs a per-command parser, and "not valid JSON" has to be checked
against the known sentences before it counts as a failure.

### 4. Without `vault=`, the CLI picks another open vault

With two vaults open, a call without `vault=` went to the one that was not intended.
The design already passes `vault=` on every call. This confirms it is required, not
just tidy.

### 5. Command details that matter for the real tools

- `path=` is matched exactly against Obsidian's index: no `.md` is added, case must
  match (spike 02), and `..` or an absolute path is simply "not found".
- `read` returns any file type, not only notes. The "notes only" rule has to be the
  MCP's own check.
- `files folder=` and `folders folder=` list **recursively**. `list_vault` has to
  filter down to direct children itself.
- `links` has no JSON format. It prints one path per line, and an unresolved link as
  `Name (unresolved)`. A note really named `X (unresolved)` cannot be told apart, and
  the link text and alias are lost. `get_outlinks` is better served by a fixed `eval`
  over `metadataCache.resolvedLinks` / `unresolvedLinks`.
- `backlinks format=json counts` returns the count as a string (`"count": "1"`).
- `search:context format=json` returns `[{file, matches: [{line, text}]}]`: matching
  lines only. Notor's `search_vault` also offers regex, `context_lines`, sorting, and
  modified-time filters. Matching that schema needs MCP-side work on top of the CLI
  (read the hit files for context) or a fixed `eval`.

### 6. Seen once, not reproduced

The very first `vault=<scratch> vault` call of the session answered
`Error: Command "vault" not found. Did you mean: daily?`. Three retries and every later
call worked. The startup check should retry once before reporting a problem.

## Not done: user-scope registration

The spike step asks for the server to be registered at user scope. That changes
`~/.claude.json` for every future session, and the attempt was blocked pending the
user's approval. The command is:

```sh
claude mcp add --scope user notor-mcp-spike \
  -e NOTOR_MCP_VAULT=<vault> \
  -- "$(command -v node)" /path/to/notor-mcp/spikes/01-read-mcp/server.mjs
```

What that would still add over the smoke test: proof that the server starts under the
environment Claude Code really gives it. The smoke test already starts it with
`PATH=/nonexistent`, so no dependence on `PATH` is expected.

## Not covered

Telling "Obsidian is not running" apart from "the CLI is switched off". Testing it
means quitting Obsidian.
