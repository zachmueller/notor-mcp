// The one module that is bundled into the vendored `review-bundle.js` (built by
// `build.mjs`, ported from spikes/06-codemirror-merge/entry.js). It exposes a small
// `NotorReview` global, so the page itself needs no build step.

import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { getChunks, unifiedMergeView } from "@codemirror/merge";

/**
 * The package default is `{scanLimit: 500}`. With that, a note longer than about 32 KB
 * is not diffed at all: the whole document becomes one chunk (spike 06). Raise the
 * limit and bound the work by time instead.
 */
export const DIFF_CONFIG = { scanLimit: 100_000, timeout: 2000 };

/**
 * One merge view for one note. The document starts as `proposed`; `original` is what
 * it is compared against (the note on disk, or "" for a new note). Each changed chunk
 * shows the original lines inline with Accept / Reject buttons:
 *   - Accept keeps the proposed text (the chunk stops being highlighted)
 *   - Reject puts the original text back
 * The note's final content is whatever the document holds at Confirm.
 *
 * `readOnly` shows the diff without buttons and without editing, for a note that will
 * not be written. `onChange` is called after every change to the document or to the
 * chunks.
 */
export function createNoteReview(parent, { original, proposed, nonce, readOnly = false, onChange = () => {} }) {
	const frozen = new Compartment();
	const extensions = [
		frozen.of([]),
		lineNumbers(),
		history(),
		drawSelection(),
		keymap.of([...defaultKeymap, ...historyKeymap]),
		markdown(),
		EditorView.lineWrapping,
		unifiedMergeView({
			original,
			mergeControls: !readOnly,
			highlightChanges: true,
			gutter: true,
			diffConfig: DIFF_CONFIG,
			// Keep the whole note visible: reviewing prose needs the context.
			collapseUnchanged: undefined,
		}),
		EditorView.updateListener.of(() => onChange()),
	];
	if (readOnly) extensions.push(EditorState.readOnly.of(true), EditorView.editable.of(false));
	if (nonce) extensions.push(EditorView.cspNonce.of(nonce));
	const view = new EditorView({ parent, state: EditorState.create({ doc: proposed, extensions }) });

	return {
		/** Final content of the note. */
		getDoc: () => view.state.doc.toString(),
		/** Chunks still highlighted, i.e. not decided. */
		pendingChunks: () => getChunks(view.state)?.chunks.length ?? 0,
		/** Reject the whole note: put the original back. */
		rejectAll: () => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: original } }),
		/**
		 * Stop all editing, after Confirm or Discard. Through the state, not the DOM:
		 * CodeMirror rewrites the editor's class and `contenteditable` on its next update
		 * (a focus change is enough), which undid a class set directly. The page's CSS
		 * hides the chunk buttons under `.frozen`.
		 */
		freeze: () => view.dispatch({
			effects: frozen.reconfigure([
				EditorState.readOnly.of(true),
				EditorView.editable.of(false),
				EditorView.editorAttributes.of({ class: "frozen" }),
			]),
		}),
	};
}
