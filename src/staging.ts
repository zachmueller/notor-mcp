// The staging overlay: one proposed version per note, in memory, for the life of the
// server process (design note, "Staging is a per-note overlay" and "Staging is
// in-memory").
//
// A gated write does not touch the vault. It runs against the note's overlay, so a
// second edit to the same note builds on the first, and the review shows one version
// per note. `baseContent` is the note as it was on disk when its first edit was staged,
// or null when the edits create the note. `submit_for_review` takes all of it as one
// batch and empties the area.
//
// Keys are vault paths in the indexed case, as the gate returns them. A note that does
// not exist yet has no indexed case, so a staged create is also found by a path that
// differs only in case (a create in another case would be the same file on a
// case-insensitive volume, and `createNote` treats it so).

import { sha256 } from "./change-log.js";
import { fold } from "./paths.js";

export interface Overlay {
	/** Vault path in the indexed case (for a create: as first staged). */
	readonly path: string;
	/** The note on disk when the first edit was staged, or null for a create. */
	readonly baseContent: string | null;
	/** SHA-256 of `baseContent`, or null for a create. */
	readonly baseHash: string | null;
	/** The note as the staged edits leave it. */
	proposedContent: string;
	/** How many staged tool calls changed its text. A staged move alone leaves it at 0. */
	edits: number;
	/** A staged move, applied after the edits at Confirm (step 7). */
	move?: { to: string; addAlias: boolean };
}

export type StageOutcome =
	/** The overlay holds the new version. */
	| { status: "staged"; overlay: Overlay }
	/** The edits now leave the note as it is on disk, so the overlay was dropped. */
	| { status: "dropped" };

export class StagingArea {
	private readonly overlays = new Map<string, Overlay>();
	private readonly locks = new Map<string, Promise<void>>();

	/**
	 * Run a staged edit of one note on its own. Claude Code can make tool calls in
	 * parallel, and two edits computed from the same overlay would otherwise lose the
	 * first one: staging has no compare-and-swap of its own. The edit reads the overlay
	 * inside `fn`.
	 */
	async exclusive<T>(path: string, fn: () => Promise<T>): Promise<T> {
		const key = fold(path);
		const before = this.locks.get(key) ?? Promise.resolve();
		let release: () => void = () => {};
		const mine = before.then(() => new Promise<void>((resolve) => { release = resolve; }));
		this.locks.set(key, mine);
		await before;
		try {
			return await fn();
		} finally {
			release();
			if (this.locks.get(key) === mine) this.locks.delete(key);
		}
	}

	get size(): number {
		return this.overlays.size;
	}

	/** The overlay of a note, or undefined. */
	get(path: string): Overlay | undefined {
		const exact = this.overlays.get(path);
		if (exact) return exact;
		const wanted = fold(path);
		for (const overlay of this.overlays.values()) {
			if (overlay.baseContent === null && fold(overlay.path) === wanted) return overlay;
		}
		return undefined;
	}

	/**
	 * Stage a new version of a note. The first call for a note records its base; later
	 * calls only replace the proposed text. A version equal to the base is no change, so
	 * the overlay goes away.
	 */
	stage(path: string, base: string | null, proposed: string): StageOutcome {
		const existing = this.get(path);
		if (existing) {
			if (existing.baseContent !== null && proposed === existing.baseContent && !existing.move) {
				this.overlays.delete(existing.path);
				return { status: "dropped" };
			}
			existing.proposedContent = proposed;
			existing.edits++;
			return { status: "staged", overlay: existing };
		}
		if (base !== null && proposed === base) return { status: "dropped" };
		const overlay: Overlay = {
			path,
			baseContent: base,
			baseHash: base === null ? null : sha256(base),
			proposedContent: proposed,
			edits: 1,
		};
		this.overlays.set(path, overlay);
		return { status: "staged", overlay };
	}

	/**
	 * Stage a move of an existing note, or change or drop the one staged. `base` is the
	 * note on disk, used when the note has no overlay yet (its proposed text is then the
	 * base). `to === path` drops the move, and the overlay with it when nothing else is
	 * staged. A staged new note is not moved: see `relocate`.
	 */
	stageMove(path: string, base: string, to: string, addAlias: boolean): { status: "staged"; overlay: Overlay } | { status: "dropped" } {
		const existing = this.get(path);
		if (to === path) {
			if (!existing) return { status: "dropped" };
			delete existing.move;
			if (existing.baseContent !== null && existing.proposedContent === existing.baseContent) {
				this.overlays.delete(existing.path);
				return { status: "dropped" };
			}
			return { status: "staged", overlay: existing };
		}
		if (existing) {
			existing.move = { to, addAlias };
			return { status: "staged", overlay: existing };
		}
		const overlay: Overlay = { path, baseContent: base, baseHash: sha256(base), proposedContent: base, edits: 0, move: { to, addAlias } };
		this.overlays.set(path, overlay);
		return { status: "staged", overlay };
	}

	/** Give a staged new note another path. Nothing is on disk, so nothing moves. */
	relocate(path: string, to: string): Overlay | undefined {
		const overlay = this.get(path);
		if (!overlay || overlay.baseContent !== null) return undefined;
		this.overlays.delete(overlay.path);
		const moved: Overlay = { ...overlay, path: to };
		this.overlays.set(to, moved);
		return moved;
	}

	/** The overlay whose staged move goes to `path` (folded), or undefined. */
	movingTo(path: string): Overlay | undefined {
		const wanted = fold(path);
		for (const overlay of this.overlays.values()) if (overlay.move && fold(overlay.move.to) === wanted) return overlay;
		return undefined;
	}

	/**
	 * Drop a note's overlay: the one at this exact path, or else the only one whose path
	 * differs from it in case alone. Two such (possible on a case-sensitive volume) is
	 * "ambiguous", and nothing is dropped.
	 */
	remove(path: string): Overlay | "ambiguous" | undefined {
		const exact = this.overlays.get(path);
		const found = exact ? [exact] : [...this.overlays.values()].filter((o) => fold(o.path) === fold(path));
		if (found.length > 1) return "ambiguous";
		const [overlay] = found;
		if (overlay) this.overlays.delete(overlay.path);
		return overlay;
	}

	/** Every overlay, in the order the notes were first staged. */
	list(): Overlay[] {
		return [...this.overlays.values()];
	}

	/** Take every overlay out, as one batch. */
	takeAll(): Overlay[] {
		const all = this.list().map((o) => ({ ...o, ...(o.move ? { move: { ...o.move } } : {}) }));
		this.overlays.clear();
		return all;
	}

	/** Put a batch back, after a submit that could not save it. */
	restore(batch: readonly Overlay[]): void {
		for (const overlay of batch) if (!this.overlays.has(overlay.path)) this.overlays.set(overlay.path, { ...overlay });
	}
}

/** The reminder that ends every response while anything is staged. */
export function stagedReminder(count: number): string {
	return `${count} note${count === 1 ? "" : "s"} staged, not submitted: NOT applied until the user confirms them. Call submit_for_review when the batch is ready.`;
}
