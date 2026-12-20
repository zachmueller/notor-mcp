# Spike 05: `processFrontMatter` versus an MCP-side YAML edit

**Question.** The design applies `update_frontmatter` two ways: Obsidian's
`processFrontMatter` for approved notes, and the `yaml` package's Document API for
staged notes. How far do the two differ on real frontmatter?

**Answer.** They agree byte for byte on about 97% of notes. That is the wrong question,
though: **both rewrite lines they were not asked to touch**, in about 14% of notes. A
third approach, a line splice, changes only the lines of the keys named in the call.

**Recommendation: use the splice for approved and staged notes alike, through the normal
compare-and-swap, and do not call `processFrontMatter` at all.**

## The three approaches

For one operation `{set, remove}`:

- **P.** `app.fileManager.processFrontMatter`. Obsidian parses the block to an object,
  runs the callback, and writes the whole block out again from the object.
- **Y.** `yaml.parseDocument`, `doc.set` / `doc.delete`, `doc.toString()`. Keeps
  comments and most styles, but still prints the whole block again.
- **S.** Splice. Use `yaml` only to find each top-level key's source range and to print
  the new value. Replace those lines in the original text and copy everything else
  through untouched. `yamlSplice` in `run.mjs`, about 40 lines.

## Results on real frontmatter

Run over every note with frontmatter in the author's vault (about 7,900 notes, read-only,
counts only). The operation adds one new key, so every existing line counts as
untouched.

| | Notes where untouched lines change | What changes |
|---|---|---|
| P | 14.5% | trailing whitespace 11.3%, flow collections 2.4%, quote style 1.1%, values 0.6% |
| Y | 13.6% | trailing whitespace 11.3%, flow collections 2.4% |
| S | 0% | nothing |

- P and Y give identical bytes in 96.8% of notes.
- S parses to the same data as P in 100% of notes.
- No block failed to parse in any of the three.
- **A no-op is not a no-op for P.** Calling `processFrontMatter` with a callback that
  does nothing still rewrites 14.5% of notes.

## What P rewrites

From the synthetic fixtures (`fixtures.mjs`, 30 shapes; `run.mjs --verbose` prints the
before and after):

| Input | After `processFrontMatter` |
|-------|----------------------------|
| `# comment` lines, `key: value # comment` | comments removed |
| blank lines between keys | removed |
| `title: "Plain words"`, `link: '[[Note]]'` | `title: Plain words`, `link: "[[Note]]"` |
| `tags: [a, b]`, `meta: {k: v}` | expanded to block style |
| lists indented by 0 or 4 spaces | re-indented to 2 |
| `key: value` with trailing spaces | trailing spaces removed |
| `version: 1.10`, `n: 010`, `x: 0x1F`, `y: 1e3` | `1.1`, `10`, `31`, `1000` |
| `key: null`, `key: ~` | `key:` |
| `time: "12:30"`, `flag: "yes"` | `time: 12:30`, `flag: yes` |
| `summary: >-` folded block | one plain line |
| `&anchor` / `*alias` | alias replaced by a copy |
| empty block `---` `---` | block removed |
| CRLF block | rewritten lines get LF: mixed line endings |

Several of these change what another YAML reader would see (`010` to `10`, `"yes"` to
`yes`), not just the formatting.

Y avoids most of that, but once it changes anything it also strips trailing whitespace,
pads flow collections (`[ a, b ]`), re-indents lists, drops a trailing blank line, and
reflows folded text.

## Why the splice is the right choice

- **Reviews show only what was asked for.** A staged `update_frontmatter` appears in the
  merge view as the changed key and nothing else. With P or Y, one note in seven would
  show unrelated frontmatter churn for the reviewer to wade through.
- **One code path.** Approved and staged notes get identical bytes for the same call.
  The risk the design note lists ("Frontmatter formatting differs by path") disappears
  instead of being measured.
- **It is pure text-in, text-out,** so it is unit-tested against the in-memory fake with
  no Obsidian involved, and it applies through the same compare-and-swap snippet as
  `replace_in_note`. No second `eval` snippet is needed.
- **Change-log diffs stay small.**
- **New values still look like Obsidian wrote them.** The `yaml` stringifier matches
  Obsidian's output for new keys: plain scalars, `"[[wikilinks]]"` in double quotes,
  block lists indented by 2. Where P left the rest of the block alone, P and S produce
  the same bytes.
- Spike 04 showed that `vault.process` merges with unsaved typing in an open editor, so
  nothing is lost by not going through `processFrontMatter` (which is itself only
  `vault.process` with a text transform).

## Limits of the splice

- **Top-level keys only,** which is all `update_frontmatter`'s `set` and `remove` do.
- **Setting an existing key replaces that key's lines,** so a trailing comment on the
  line is lost, and a list is reprinted in block style even if it was written
  `[a, b]`. That is inside the touched key, so it is expected.
- **Removing a key that holds an `&anchor` used elsewhere** leaves a dangling alias.
  Detect and refuse.
- **Invalid YAML** is an error result. The MCP should not try to repair a block it
  cannot parse.
- **Duplicate keys:** the first match is edited. `yaml` reports duplicates as an error
  by default, so this surfaces as invalid YAML.

## How the comparison was run

`processFrontMatter(file, fn)` is `vault.process(file, text => transform(text, fn))`, and
the transform is not exported. The snippet calls the real method with a stand-in
`this.vault.process` that hands it a string, so Obsidian's own transform runs in memory
and no file is written. On all 30 fixtures the result is byte-identical to running
`processFrontMatter` on a real file in the scratch vault.

For the real-vault run, frontmatter blocks went to Obsidian through a temp file in
`os.tmpdir()` and were never written into any vault. Nothing from the real vault is in
this repo:

```sh
NOTOR_SPIKE_VAULT=<scratch> node spikes/05-frontmatter-formatting/run.mjs --vault-dir ~/vault
```
