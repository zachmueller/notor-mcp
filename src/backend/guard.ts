// The unsaved-typing guard, as a pure function. This is the rule that the fixed
// `APPLY` snippet runs inside Obsidian (see `snippets.ts`), written out once more in
// TypeScript so that the fake backend applies the same rule and the snippet's copy can
// be checked against it in tests. The snippet stays the authority: it is what runs.
//
// The rule (spike 09, part C; design note "A write is refused while it would land on my
// unsaved typing"):
// - The edit replaces a range of lines: the common prefix and suffix of `base` and
//   `next` are left alone.
// - A view has unsaved typing when its `dirty` flag says so. When the view has no
//   boolean `dirty` (it is not part of Obsidian's API), the buffer decides: the view
//   has unsaved typing when its buffer differs from the file, line endings normalised.
// - For each view with unsaved typing, the typed range is the lines that differ between
//   the file and the buffer. If it overlaps or touches the edit's range, refuse.
// - A note with CRLF line endings is refused while any view has unsaved typing: the
//   editor does not take the edit in, and its autosave writes the edit away.

export interface EditorView {
	/** What the editor holds (`view.getViewData()`). */
	buffer: string;
	/** `view.dirty`, or undefined when the field is missing. */
	dirty: boolean | undefined;
}

export interface GuardDecision {
	refused: null | "overlap" | "crlf";
	/** Some view had no boolean `dirty`. */
	flagMissing: boolean;
}

const lines = (s: string) => s.replace(/\r\n/g, "\n").split("\n");

/** `[first changed line, line after the last changed one)` of `a`, compared with `b`. */
export function changedRange(a: readonly string[], b: readonly string[]): [number, number] {
	let p = 0;
	while (p < a.length && p < b.length && a[p] === b[p]) p++;
	let s = 0;
	while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
	return [p, a.length - s];
}

export function guardEdit(base: string, next: string, views: readonly EditorView[]): GuardDecision {
	const B = lines(base);
	const edit = changedRange(B, lines(next));
	const crlf = base.includes("\r\n");
	let flagMissing = false;
	for (const view of views) {
		const buffer = lines(view.buffer);
		let unsaved = view.dirty;
		if (typeof unsaved !== "boolean") {
			flagMissing = true;
			unsaved = buffer.join("\n") !== B.join("\n");
		}
		if (!unsaved) continue;
		if (crlf) return { refused: "crlf", flagMissing };
		const user = changedRange(B, buffer);
		// Touching counts: a neighbouring line is close enough to misplace typed text.
		if (user[0] <= edit[1] && user[1] >= edit[0]) return { refused: "overlap", flagMissing };
	}
	return { refused: null, flagMissing };
}
