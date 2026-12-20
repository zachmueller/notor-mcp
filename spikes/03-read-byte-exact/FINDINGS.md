# Spike 03: is `read` byte-exact?

**Question.** The compare-and-swap needs a base that matches the note byte for byte.
Does `read path=` stay exact for a note with no trailing newline and for CRLF line
endings?

**Answer.** CRLF is fine. A note with no trailing newline is **not**: `read` appends a
`\n` to any content that does not already end in one. So `read` cannot supply the base.
A fixed `eval` that calls `app.vault.adapter.read` can.

This matters in practice. In the author's vault, about 18% of notes do not end in a
newline (none use CRLF or a BOM).

## Results

`run.mjs` writes 23 fixtures straight to the scratch vault's folder, so the bytes on
disk are known, and reads each one back four ways.

| Fixture | Bytes | A. `read path=` | B. eval `vault.read` | C. eval `adapter.read` | D. eval `adapter.readBinary` |
| --- | --- | --- | --- | --- | --- |
| `lf-trailing-newline` | 19 | exact | exact | exact | exact |
| `lf-no-trailing-newline` | 18 | **adds a final `\n`** | exact | exact | exact |
| `lf-two-trailing-newlines` | 20 | exact | exact | exact | exact |
| `lf-many-trailing-newlines` | 9 | exact | exact | exact | exact |
| `trailing-spaces-last-line` | 12 | **adds a final `\n`** | exact | exact | exact |
| `trailing-tab-then-newline` | 11 | exact | exact | exact | exact |
| `leading-blank-lines` | 10 | exact | exact | exact | exact |
| `leading-spaces` | 23 | exact | exact | exact | exact |
| `crlf-trailing` | 22 | exact | exact | exact | exact |
| `crlf-no-trailing` | 20 | **adds a final `\n`** | exact | exact | exact |
| `mixed-line-endings` | 16 | exact | exact | exact | exact |
| `lone-cr` | 14 | **adds a final `\n`** | exact | exact | exact |
| `empty` | 0 | exact | exact | exact | exact |
| `only-newline` | 1 | exact | exact | exact | exact |
| `only-spaces` | 3 | **adds a final `\n`** | exact | exact | exact |
| `bom-prefix` | 11 | **BOM stripped** | **BOM stripped** | exact | exact |
| `unicode-nfc` | 35 | exact | exact | exact | exact |
| `unicode-nfd` | 15 | exact | exact | exact | exact |
| `looks-like-cli-error` | 23 | exact | exact | exact | exact |
| `looks-like-eval-result` | 6 | exact | exact | exact | exact |
| `frontmatter-crlf` | 28 | exact | exact | exact | exact |
| `big-1mb` | 1,260,000 | exact | exact | exact | exact |
| `invalid-utf8` | 5 | invalid bytes → U+FFFD | invalid bytes → U+FFFD | invalid bytes → U+FFFD | exact |

Exact: A 16/23, B 21/23, C 22/23, D 23/23.

## What this means

- **`read path=` (A) is ambiguous.** Its output for a note ending `…line` and one ending
  `…line\n` is identical, so the true ending cannot be recovered from it. It also cannot
  tell a missing note from a note whose text is the error sentence
  (`Error: File "…" not found.` on stdout, exit 0), which the design already works
  around with an existence check.
- **`vault.read` (B) hides a BOM.** `vault.process` does not: its callback gets the BOM
  (spike 02). A base from `vault.read` would be stale forever on such a file.
- **`adapter.read` (C) is the base to use.** It is exactly the string `vault.process`
  compares against, it is exact on every valid UTF-8 fixture, and a string is what the
  matcher and the overlay work on.
- **`adapter.readBinary` (D)** is exact even for invalid UTF-8, but the content has to
  become a string to be edited, so it buys nothing. A note with invalid UTF-8 cannot
  round-trip through any string API. The backend should detect that and refuse to edit
  the note (compare the `readBinary` bytes with the re-encoded string once, at read
  time).

## Decision

The base is read by a second fixed `eval` snippet: `app.vault.adapter.read(path)` written
to a temp file in `os.tmpdir()`, which the MCP reads and removes. The design note
already named this as the fallback. `read_note` should use the same path for what it
returns to Claude, so that Claude sees the note's real ending and a later
`replace_in_note` or `write_note` does not quietly add or drop a final newline.

The CLI's `read` is not needed at all once this exists.
