// Spike 06: the one module that gets bundled into the vendored review script.
// Exposes a small `NotorReview` global, so the page itself needs no build step.

import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import {
	acceptChunk, getChunks, getOriginalDoc, rejectChunk, unifiedMergeView,
} from "@codemirror/merge";

/**
 * The package default is `{scanLimit: 500}`. With that, a note longer than about 32 KB
 * is not diffed at all: the whole document becomes one chunk. Raise the limit and bound
 * the work by time instead.
 */
const DIFF_CONFIG = { scanLimit: 100_000, timeout: 2000 };

const CONFLICT = /^(<{7}|={7}|>{7})( |$)/m;

/**
 * One editable merge view for one note.
 *
 * The editor document starts as `proposed`. `original` is what is on disk. Each
 * changed chunk shows the original lines inline with Accept / Reject buttons:
 *   - Accept keeps the proposed text (the chunk stops being highlighted)
 *   - Reject puts the original text back
 * The note's final content is whatever the document holds at confirm time.
 */
export function createNoteReview(parent, { original, proposed, nonce, diffConfig = DIFF_CONFIG }) {
	const extensions = [
		lineNumbers(),
		history(),
		drawSelection(),
		keymap.of([...defaultKeymap, ...historyKeymap]),
		markdown(),
		EditorView.lineWrapping,
		unifiedMergeView({
			original,
			mergeControls: true,
			highlightChanges: true,
			gutter: true,
			diffConfig,
			// Keep the whole note visible: reviewing prose needs the context.
			collapseUnchanged: undefined,
		}),
	];
	if (nonce) extensions.push(EditorView.cspNonce.of(nonce));
	const view = new EditorView({ parent, state: EditorState.create({ doc: proposed, extensions }) });

	const chunks = () => getChunks(view.state)?.chunks ?? [];
	return {
		view,
		/** Final content of the note. */
		getDoc: () => view.state.doc.toString(),
		/** What the remaining highlighted chunks are compared against. */
		getOriginal: () => getOriginalDoc(view.state).toString(),
		/** Chunks still waiting for a decision. */
		pendingChunks: () => chunks().length,
		/** Positions (in the editor document) of the pending chunks. */
		chunkPositions: () => chunks().map((c) => c.fromB),
		accept: (pos) => acceptChunk(view, pos),
		reject: (pos) => rejectChunk(view, pos),
		/** Reject the whole note: put the on-disk content back. */
		rejectAll: () => {
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: original } });
		},
		/** Unresolved conflict markers block Confirm for this note. */
		hasConflictMarkers: () => CONFLICT.test(view.state.doc.toString()),
		destroy: () => view.destroy(),
	};
}
