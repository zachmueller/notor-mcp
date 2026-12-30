// The 3-way merge of a staged note whose file changed on disk after its edits were
// staged (design note, "Stale staged edits are merged when the review is opened").
//
// base     the note when its first edit was staged (`baseContent`)
// disk     the note now
// proposed the staged version (`proposedContent`)
//
// The merge is by whole lines, with each line's ending kept (`node-diff3`'s
// `diff3Merge` on arrays of lines). A paragraph is one line in these notes, so two edits
// of one paragraph overlap even when their words don't (decided 2026-12-30). Changes
// that overlap become a block of conflict markers, disk side first:
//
//   <<<<<<< on disk now (changed after staging)
//   …the disk's lines…
//   =======
//   …the proposed lines…
//   >>>>>>> proposed by Claude
//
// The labels make the opening and closing lines unlike anything a note holds by chance.
// `hasConflictMarkers` looks for those two lines only. A bare `=======` never counts: it
// is also a setext heading's underline, and once both labelled lines are gone a leftover
// one is just text.

import { diff3Merge } from "node-diff3";

export const MARKER_DISK = "<<<<<<< on disk now (changed after staging)";
export const MARKER_SEPARATOR = "=======";
export const MARKER_PROPOSED = ">>>>>>> proposed by Claude";

/** A line that opens or closes a conflict block, with any line ending. */
const MARKER_LINE = new RegExp(`^(${escape(MARKER_DISK)}|${escape(MARKER_PROPOSED)})\\r?$`, "m");

function escape(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a text still holds an opening or closing conflict marker line. */
export function hasConflictMarkers(text: string): boolean {
	return MARKER_LINE.test(text);
}

/** Split into lines, each with its own line ending; the last may have none. */
export function splitLines(text: string): string[] {
	return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export type MergeOutcome =
	/** Every change merged. `text` may equal the disk: it already had the proposal. */
	| { status: "clean"; text: string }
	/** Some changes overlap: `text` holds `conflicts` blocks of markers. */
	| { status: "conflict"; text: string; conflicts: number };

export function mergeNote(base: string, disk: string, proposed: string): MergeOutcome {
	const regions = diff3Merge(splitLines(disk), splitLines(base), splitLines(proposed), { excludeFalseConflicts: true });
	// The line ending to give a marker, and to add to a side that ends without one, so a
	// marker never runs on from the last line of a side.
	const eol = disk.includes("\r\n") ? "\r\n" : "\n";
	const ended = (lines: string[]) => {
		const out = lines.join("");
		return out === "" || out.endsWith("\n") ? out : out + eol;
	};
	let text = "";
	let conflicts = 0;
	for (const region of regions) {
		if (region.ok) {
			text += region.ok.join("");
		} else if (region.conflict) {
			conflicts++;
			// The block may start after a last line with no line ending.
			if (text !== "" && !text.endsWith("\n")) text += eol;
			text += `${MARKER_DISK}${eol}${ended(region.conflict.a)}${MARKER_SEPARATOR}${eol}${ended(region.conflict.b)}${MARKER_PROPOSED}${eol}`;
		}
	}
	return conflicts === 0 ? { status: "clean", text } : { status: "conflict", text, conflicts };
}
