# Spike 06: CodeMirror's unified merge view from one vendored bundle

**Question.** Does `@codemirror/merge`'s `unifiedMergeView` work from a single
pre-bundled script, with accept/reject per chunk and an editable document?

**Answer.** Yes. 29 of 29 checks pass in headless Chrome, served from a loopback server
shaped like the planned review server, under a Content-Security-Policy with no
`unsafe-inline`. Two behaviours of the merge view need handling, and one needs a design
decision.

- `entry.js`: the only module that is bundled. Exposes `NotorReview.createNoteReview`.
- `build.mjs`: esbuild, one IIFE file, `dist/review-bundle.js` (not committed).
- `page.html`, `page.css`, `page.js`: a plain page with no build step. `page.js` holds
  the self-test.
- `run.mjs`: the loopback server plus the headless-Chrome runner. `--serve` keeps it
  running so the page can be opened by hand.

## What was confirmed

- **One bundle, no build step for the page.** 531 KB minified, 184 KB gzipped.
  `@codemirror/view` is 167 KB of it. `@codemirror/lang-markdown` brings the HTML, CSS
  and JavaScript grammars with it, about 150 KB. Dropping Markdown highlighting would
  save that. It does not matter for a page served from loopback.
- **Per-chunk Accept and Reject buttons** (`mergeControls: true`) work by pressing the
  rendered buttons. The original text of each chunk is shown inline.
- **The document is editable,** through the browser's real input path, both inside a
  changed chunk and in unchanged text.
- **Final content is the editor document.** After one accept, one reject, and two
  reviewer edits, the document is exactly the expected text.
- **Several editors on one page** work (three notes, plus one created and destroyed).
- **Conflict markers:** a check for `<<<<<<<`, `=======`, `>>>>>>>` lines disables
  Confirm, and editing them out enables it again.
- **Size:** a 186 KB, 4,000-line note with 60 scattered changes opens in about 45 ms
  with 60 chunks, once `diffConfig` is set (below).
- **Strict CSP works.** `default-src 'none'; script-src 'self'; style-src 'self'
  'nonce-…'; connect-src 'self'`, with the nonce handed to CodeMirror through
  `EditorView.cspNonce`. No violations were reported and the editor styles applied.

## What needs handling

### 1. The default diff settings break on long notes

`unifiedMergeView` defaults to `diffConfig: {scanLimit: 500}`. With that, a document
over roughly 32 KB is not diffed at all: the whole note becomes **one chunk**, so there
is one Accept and one Reject for everything. The 186 KB test note shows 1 chunk with the
default and 60 with `{scanLimit: 100_000, timeout: 2000}`. `entry.js` sets that. The
`timeout` bounds the work on a pathological pair.

### 2. Chunks are coarser than changes

A chunk is a run of changed lines. Two changes get separate buttons only when at least
one unchanged line **with text** lies between them:

| Changes | Chunks |
|---------|--------|
| On adjacent lines | 1 |
| In two paragraphs separated by one blank line | 1 |
| Separated by one unchanged line of text | 2 |

In prose, edits to two neighbouring paragraphs therefore share one Accept/Reject pair.
The reviewer can still keep one and undo the other by editing the text, which is the
reason for choosing an editable view. Worth one line of help text on the page.

### 3. What "Accept" means, and what an undecided chunk means

- **Accept** does not change the document. It moves the baseline, so the chunk stops
  being highlighted.
- **Reject** changes the document back to the original text for that chunk.
- A chunk the reviewer never clicked is still in the document as proposed.

So at Confirm, **undecided means accepted**. That is consistent with "the final content
is the editor's document", but it should be a stated decision, and the page should show
how many chunks are undecided (the spike page has a badge per note). The per-note result
needs no chunk bookkeeping: `applied` when the final document equals the proposal,
`rejected` when it equals the on-disk content, `modified` otherwise.

### 4. Conflict markers get Accept/Reject buttons too

In a rebased note with conflict markers, the marker lines are themselves "changes"
against the disk, so they are rendered as chunks with buttons. Pressing Reject on a
marker chunk deletes that part, which resolves the conflict in a way that is easy to get
wrong. Options for step 6: turn `mergeControls` off for a note until its markers are
gone, or render conflicts with dedicated "keep disk / keep proposed" buttons.

## Notes for the review server

The throwaway server in `run.mjs` tried out the planned guards, and they behave:

- Bound to `127.0.0.1` on a random port (checked with `lsof`).
- **The token is a path prefix** (`/r/<token>/…`), not a query parameter. The page's
  relative URLs (`page.js`, the bundle, the result POST) then carry it automatically,
  and every route is covered by one check. A page refresh works.
- The `Host` header must equal `127.0.0.1:<port>`. `localhost:<port>` is refused, so the
  browser must be opened on the `127.0.0.1` URL.
- No token gives 404, a wrong `Host` gives 403.
- `Referrer-Policy: no-referrer` keeps the token out of any outgoing request.

## Not covered

Keyboard shortcuts for accept/reject, undo across a reject, dark mode, and how the page
looks with 20 notes. None of them is a risk to the choice of stack.
