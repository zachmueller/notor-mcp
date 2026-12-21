# Spike 07: the registered server, called from a real session

**Question.** Spike 01 registered the read-only server at user scope and saw it connect.
Do its tools appear in a real Claude Code session, do they prompt for permission, and
does anything differ from the stdio smoke test?

**Answer.** The tools appear and work, and they need permission until an allow rule
names the server. Three things differ from the smoke test, and all three come from real
note content rather than from the transport: tool schemas are loaded on demand, results
are much larger than the fixtures suggested, and a note over Claude Code's output cap
does not come back through the tool at all.

## How it was tested

- **By hand,** in an interactive session (the editor extension, Claude Code 2.1.353)
  started in this repo: one call to each of the four tools against the real vault. A
  note under an approved folder, a search scoped to that folder, a folder listing, and
  the backlinks of a hub note.
- **`run.mjs`,** which starts headless sessions (`claude -p`) in an empty temp folder
  and reads their event stream. 11 of 11 checks pass. It measures tool output but never
  prints it.
  - A: default permission mode, no allow rule, one tool call.
  - B: the same with `--allowedTools mcp__notor-mcp-spike`, all four tools.
  - C: `read_note` on a generated 150 KB note in the scratch vault, through a
    session-only copy of the same server.

## Findings

### 1. The tools appear, but only by name until they are looked up

The session lists all four tools and reports the server as `connected` with source
`user`, from a working directory that has nothing to do with this repo.

Their schemas and descriptions are **deferred**. In the interactive session and in every
headless one, the model first had to fetch the schema through Claude Code's tool search
and only then could call the tool. That held with 112 tools in the session and with 25.
In the interactive session the server was also still connecting when the first turn
began, and its tools arrived a moment later.

So until Claude searches, it knows a tool's name and nothing else. Two consequences:

- The tool **name** has to say what the tool does. The Notor names do.
- Anything Claude must know before it picks a tool cannot live only in a tool
  description. The standing `CLAUDE.md` policy has to name the tools. The MCP
  `instructions` field is the other place: Claude Code puts a server's instructions
  into the session up front, deferred tools or not (seen for other servers in the same
  session; the spike server sends none).

### 2. Permission

| Session | Result |
|---------|--------|
| Default mode, no allow rule | The call is stopped: `Claude requested permissions to use mcp__notor-mcp-spike__list_vault, but you haven't granted it yet.` Headless, that is a denial. Interactive, it is the prompt. |
| `--allowedTools mcp__notor-mcp-spike` | All four tools run, no denials. |
| Interactive, auto mode (the by-hand run) | All four ran without a denial. Whether a prompt was shown is not visible from the model's side. |

A rule that names only the server (`mcp__<server>`) covers every tool of that server.
That is the form the design plans for the real server, so it works as written. It does
not cover a differently named server, which is why the spike server needs permission.

### 3. Results are much larger on real notes

| Tool | Time | Result |
|------|------|--------|
| `read_note` (a 45 KB note) | 45–52 ms | 44,748 chars |
| `search_vault` (limit 5, three files hit) | 83–95 ms | 11,193 chars in 42 lines, longest line 896 chars |
| `list_vault` (limit 10) | 70–80 ms | 391 chars |
| `get_backlinks` (a note with one backlink) | 40–43 ms | 90 chars |
| `get_backlinks` (a hub note, by hand) | | 58 paths, no cap |

Latency is fine: the vault has about 8,000 notes plus 4,600 linked-in files, and no
call took 100 ms.

The size is the difference. The fixtures had short lines with one match each. Real
notes do not:

- **A paragraph is one line.** `search:context` returns the whole line, so one hit can
  be 900 characters. A three-file search cost 11 KB.
- **`search:context` returns one entry per match, not per line.** A line with three
  matches is listed three times, each time in full.
- **`get_backlinks` has no limit.** A hub note returns every linking path.

The real tools need to drop repeated line numbers, cut a long line down to a window
around the match, and cap `get_backlinks` the way `list_vault` and `search_vault` are
capped.

### 4. A note over the output cap never reaches Claude through the tool

`read_note` on a 150 KB note returned this instead of the note:

```
Error: result (153,641 characters across 1,984 lines) exceeds maximum allowed tokens.
Output has been saved to ~/.claude/projects/<cwd>/<session>/tool-results/mcp-<server>-read_note-<id>.txt.
```

followed by instructions to read that file in chunks with the built-in tools. A 45 KB
note came back whole. The cap itself was not measured; Claude Code documents it as a
token limit that `MAX_MCP_OUTPUT_TOKENS` raises.

What this means for the real server:

- **Note text lands outside the vault and outside `~/.notor-mcp/`.** Claude Code writes
  the full note into its own project folder. With `--no-session-persistence` the file
  was removed when the session ended; a normal session keeps its folder.
- **The rest of the read happens through built-in Read,** where the MCP cannot attach
  the "staged, NOT applied" warning as a separate block or apply `excludePaths`.
- It is rare but real: in the vault used here, 0.1% of notes are over 100 KB and 0.9%
  are over 40 KB.

`read_note` should keep its own results under the cap: either line-based paging
(`offset` / `limit`, as Claude Code's own Read has) or a refusal above a size limit
that says how to read the note in parts. Notor's `read_note` has neither.

### 5. Not seen again

Spike 01 once got `Error: Command "vault" not found` on the first call of a session.
It did not happen in any of the sessions here.

## What this changes

1. **Give `read_note` paging or a size cap** so that a large note is never handed to
   Claude Code's overflow file. (New.)
2. **Trim `search_vault` output** (one entry per line, long lines cut to a window) and
   **cap `get_backlinks`**. (New, implementation detail.)
3. **Send MCP `instructions` from the real server,** and name the tools in the
   `CLAUDE.md` policy, because tool descriptions are not in context until a tool is
   looked up. (New.)
4. The planned allow rule `mcp__notor-mcp` is confirmed to cover all of a server's
   tools. (No change.)

## Not covered

- **The interactive permission prompt itself.** The headless denial is the same
  decision, but the dialog was not seen: the interactive session ran in auto mode.
- **The exact output cap.** 45 KB passed and 154 KB did not.
- **Whether a server's `instructions` reach a headless session the same way.** They
  were seen in the interactive session only, and for other servers.
- **A session started while Obsidian is closed.** That belongs to spike 10.

## Running it

```sh
NOTOR_SPIKE_VAULT=<scratch> node spikes/07-registered-server/run.mjs <folder> <note path> <search query>
```

The three arguments name a folder, a note, and a search term in the vault the registered
server points at. The sessions cost about $1 in model tokens. Without
`NOTOR_SPIKE_VAULT` the oversized-note part is skipped.
