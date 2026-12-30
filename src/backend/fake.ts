// An in-memory `VaultBackend` for unit tests. It behaves like the Obsidian CLI backend
// in the ways the gate and the tools depend on:
//
// - the index is exact-case, and lookups through `stat` ignore case
// - `readNote`, `properties`, `backlinks` and `outlinks` need the exact indexed path
// - `search` returns one entry per match, with the whole line
// - `list` is recursive and gives each file's modified time and size
// - `realpath` follows the symlinks it was told about
// - `applyNote` is a compare-and-swap with the same unsaved-typing guard as the
//   snippet (`guard.ts`), against editors a test opens with `openEditor`
// - `createNote` refuses a path that exists in any case
// - `moveNote` checks what the `MOVE` snippet checks, renames the file, and rewrites
//   the wikilinks that pointed at it to the new name
//
// It is not a model of Obsidian. Link resolution in particular is the simple case
// only: by name, or by a path suffix, with the shortest path winning.

import { parse as parseYaml } from "yaml";
import { guardEdit, type EditorView } from "./guard.js";
import {
	BackendError, type ApplyResult, type CreateResult, type FolderListing, type MoveResult, type NoteContent,
	type Outlinks, type PathStat, type SearchHit, type VaultBackend,
} from "./types.js";
import { fold, parentOf } from "../paths.js";

export interface FakeVaultOptions {
	/** Absolute path the fake vault pretends to live at. */
	root?: string;
	/** Vault path → content. Folders are implied by the files in them. */
	files?: Record<string, string>;
	/** Folders that exist without any file in them. */
	folders?: string[];
	/** Vault path of a symlink (a folder or a file) → the absolute path it points to. */
	symlinks?: Record<string, string>;
	/** Vault paths of notes whose bytes are not valid UTF-8. */
	invalidUtf8?: string[];
	/**
	 * Vault path → last modified, in milliseconds. A file that is not listed gets a time
	 * one minute after the file before it, starting at `FAKE_EPOCH`.
	 */
	mtimes?: Record<string, number>;
}

/** The modified time of the first file in a fake vault. */
export const FAKE_EPOCH = Date.UTC(2026, 0, 1);

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const WIKILINK = /!?\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;

export class FakeVaultBackend implements VaultBackend {
	readonly root: string;
	private readonly files = new Map<string, string>();
	private readonly mtimes = new Map<string, number>();
	private readonly folders = new Set<string>();
	private readonly symlinks: Array<{ segments: string[]; target: string }>;
	private readonly invalidUtf8: Set<string>;
	/** Set to make every call fail the way an unreachable Obsidian does. */
	unavailable: BackendError | null = null;
	/** Every backend call, in order, as `method path`. */
	readonly calls: string[] = [];

	constructor(options: FakeVaultOptions = {}) {
		this.root = options.root ?? "/vault";
		for (const [path, content] of Object.entries(options.files ?? {})) {
			this.write(path, content, options.mtimes?.[path]);
		}
		for (const folder of options.folders ?? []) this.addFolder(folder);
		this.symlinks = Object.entries(options.symlinks ?? {}).map(([link, target]) => ({
			segments: fold(link).split("/"),
			target,
		}));
		this.invalidUtf8 = new Set(options.invalidUtf8 ?? []);
	}

	/** Create or replace a file. */
	write(path: string, content: string, mtime?: number): void {
		this.mtimes.set(path, mtime ?? this.mtimes.get(path) ?? FAKE_EPOCH + this.files.size * 60_000);
		this.files.set(path, content);
		this.addFolder(parentOf(path));
	}

	private addFolder(folder: string): void {
		for (let f = folder; f !== ""; f = parentOf(f)) this.folders.add(f);
	}

	private enter(method: string, path: string): void {
		this.calls.push(`${method} ${path}`);
		if (this.unavailable) throw this.unavailable;
	}

	private findInsensitive(path: string): { kind: "file" | "folder"; path: string } | null {
		if (this.files.has(path)) return { kind: "file", path };
		if (this.folders.has(path)) return { kind: "folder", path };
		const wanted = fold(path);
		for (const file of this.files.keys()) if (fold(file) === wanted) return { kind: "file", path: file };
		for (const folder of this.folders) if (fold(folder) === wanted) return { kind: "folder", path: folder };
		return null;
	}

	async vaultRoot(): Promise<string> {
		this.enter("vaultRoot", "");
		return this.root;
	}

	async stat(path: string): Promise<PathStat> {
		this.enter("stat", path);
		if (path === "") return { kind: "folder", path: "" };
		const found = this.findInsensitive(path);
		if (found) return found;
		const segments = path.split("/");
		for (let n = segments.length - 1; n > 0; n--) {
			const ancestor = this.findInsensitive(segments.slice(0, n).join("/"));
			if (!ancestor) continue;
			if (ancestor.kind !== "folder") break;
			return { kind: "missing", path: `${ancestor.path}/${segments.slice(n).join("/")}` };
		}
		return { kind: "missing", path };
	}

	private linkpath(name: string): string | null {
		const wanted = fold(name);
		const candidates = [...this.files.keys()].filter((file) => {
			const folded = fold(file);
			const forms = folded.endsWith(".md") ? [folded, folded.slice(0, -3)] : [folded];
			return forms.some((form) => form === wanted || form.endsWith(`/${wanted}`));
		});
		candidates.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
		return candidates[0] ?? null;
	}

	async resolveLinkpath(name: string): Promise<string | null> {
		this.enter("resolveLinkpath", name);
		return this.linkpath(name);
	}

	async realpath(path: string): Promise<string> {
		this.enter("realpath", path);
		if (path === "") return this.root;
		const segments = path.split("/");
		const folded = segments.map(fold);
		let best: { segments: string[]; target: string } | null = null;
		for (const link of this.symlinks) {
			if (link.segments.length > folded.length) continue;
			if (!link.segments.every((s, i) => s === folded[i])) continue;
			if (!best || link.segments.length > best.segments.length) best = link;
		}
		if (!best) return `${this.root}/${path}`;
		return [best.target, ...segments.slice(best.segments.length)].join("/");
	}

	async readNote(path: string): Promise<NoteContent | null> {
		this.enter("readNote", path);
		const content = this.files.get(path);
		if (content === undefined) return null;
		return { content, validUtf8: !this.invalidUtf8.has(path) };
	}

	async list(folder: string): Promise<FolderListing | null> {
		this.enter("list", folder);
		if (folder !== "" && !this.folders.has(folder)) return null;
		const below = (p: string) => folder === "" || p.startsWith(`${folder}/`);
		return {
			folders: [...this.folders].filter(below).sort(),
			files: [...this.files.keys()].filter(below).sort().map((file) => ({
				path: file,
				mtime: this.mtimes.get(file) ?? FAKE_EPOCH,
				size: Buffer.byteLength(this.files.get(file) ?? "", "utf8"),
			})),
		};
	}

	async search(pattern: string, folder: string): Promise<SearchHit[]> {
		this.enter("search", pattern);
		let regex: RegExp;
		try {
			regex = new RegExp(pattern, "gi");
		} catch (e) {
			throw new BackendError("invalid-query", `Invalid search pattern. ${(e as Error).message}`);
		}
		const hits: SearchHit[] = [];
		for (const [file, content] of this.files) {
			if (!file.toLowerCase().endsWith(".md")) continue;
			if (folder !== "" && !file.startsWith(`${folder}/`)) continue;
			const matches: SearchHit["matches"] = [];
			content.split("\n").forEach((text, i) => {
				const count = [...text.matchAll(regex)].length;
				for (let n = 0; n < count; n++) matches.push({ line: i + 1, text });
			});
			if (matches.length > 0) hits.push({ file, matches });
		}
		return hits;
	}

	private require(path: string): string {
		const content = this.files.get(path);
		if (content === undefined) throw new BackendError("not-found", `File "${path}" not found.`);
		return content;
	}

	async properties(path: string): Promise<Record<string, unknown> | null> {
		this.enter("properties", path);
		const match = FRONTMATTER.exec(this.require(path));
		if (!match) return null;
		const data: unknown = parseYaml(match[1] ?? "");
		return typeof data === "object" && data !== null && !Array.isArray(data)
			? (data as Record<string, unknown>)
			: null;
	}

	private links(path: string): Outlinks {
		const resolved = new Set<string>();
		const unresolved = new Set<string>();
		for (const match of this.require(path).matchAll(WIKILINK)) {
			const name = (match[1] ?? "").trim();
			const target = this.linkpath(name);
			if (target) resolved.add(target);
			else unresolved.add(name);
		}
		return { resolved: [...resolved], unresolved: [...unresolved] };
	}

	async backlinks(path: string): Promise<string[]> {
		this.enter("backlinks", path);
		this.require(path);
		return [...this.files.keys()].filter(
			(file) => file.toLowerCase().endsWith(".md") && this.links(file).resolved.includes(path),
		);
	}

	async outlinks(path: string): Promise<Outlinks> {
		this.enter("outlinks", path);
		return this.links(path);
	}

	// ── Writes ─────────────────────────────────────────────────────────────────────

	/**
	 * Open an editor on a note. `typed` is the editor's buffer (by default the file as
	 * it is); `dirty` is `view.dirty`, or "missing" for a view without the field.
	 * Returns the view, so a test can type into it or save it.
	 */
	openEditor(path: string, typed?: string, dirty: boolean | "missing" = typed !== undefined): FakeEditor {
		const editor: FakeEditor = { path, buffer: typed ?? this.files.get(path) ?? "", dirty };
		this.editors.push(editor);
		return editor;
	}

	/** What Obsidian's autosave does: write each dirty view's buffer and clear its flag. */
	autosave(path?: string): void {
		for (const editor of this.editors) {
			if (path !== undefined && editor.path !== path) continue;
			if (editor.dirty === true || (editor.dirty === "missing" && editor.buffer !== this.files.get(editor.path))) {
				this.write(editor.path, editor.buffer);
				if (editor.dirty === true) editor.dirty = false;
			}
		}
	}

	/** Every applied write, in order. */
	readonly writes: Array<{ path: string; content: string }> = [];
	/** Called inside `applyNote` after the base has been read and before the write. */
	beforeApply: ((path: string) => void) | null = null;
	/** Set to make the next write fail with this error, writing nothing. */
	failNextWrite: BackendError | null = null;
	private readonly editors: FakeEditor[] = [];

	private views(path: string): EditorView[] {
		return this.editors
			.filter((e) => e.path === path)
			.map((e) => ({ buffer: e.buffer, dirty: e.dirty === "missing" ? undefined : e.dirty }));
	}

	private takeFailure(): void {
		const failure = this.failNextWrite;
		this.failNextWrite = null;
		if (failure) throw failure;
	}

	async applyNote(path: string, base: string, next: string): Promise<ApplyResult> {
		this.enter("applyNote", path);
		const current = this.files.get(path);
		if (current === undefined) return { status: "not-found" };
		this.beforeApply?.(path);
		const now = this.files.get(path) ?? "";
		const guard = guardEdit(base, next, this.views(path));
		if (now !== base) return { status: "stale", dirtyFlagMissing: guard.flagMissing };
		if (guard.refused) return { status: "open-and-dirty", reason: guard.refused, dirtyFlagMissing: guard.flagMissing };
		this.takeFailure();
		this.write(path, next);
		this.writes.push({ path, content: next });
		// An open, clean editor takes the change in, as Obsidian's does.
		for (const editor of this.editors) if (editor.path === path && editor.dirty !== true) editor.buffer = next;
		return { status: "applied", dirtyFlagMissing: guard.flagMissing };
	}

	async createNote(path: string, content: string): Promise<CreateResult> {
		this.enter("createNote", path);
		const existing = this.findInsensitive(path);
		if (existing) return { status: "exists", path: existing.path };
		const parent = parentOf(path);
		const folder = parent === "" ? null : this.findInsensitive(parent);
		if (folder && folder.kind === "file") return { status: "exists", path: folder.path };
		this.takeFailure();
		this.write(path, content);
		this.writes.push({ path, content });
		return { status: "created" };
	}
	/** Obsidian's "Automatically update internal links". */
	linkUpdates = true;
	/** Set to make the next move happen and report, as a lost result would, that the rewritten files are unknown. */
	loseNextMoveResult = false;
	/** Every move, in order. */
	readonly moves: Array<{ from: string; to: string }> = [];

	async linkUpdatesOn(): Promise<boolean> {
		this.enter("linkUpdatesOn", "");
		return this.linkUpdates;
	}

	async moveNote(from: string, to: string): Promise<MoveResult> {
		this.enter("moveNote", from);
		if (!this.linkUpdates) return { status: "links-setting-off" };
		const content = this.files.get(from);
		if (content === undefined) return { status: "not-found" };
		if (from === to) return { status: "same-path" };
		const hit = this.findInsensitive(to);
		if (hit?.path === from) return { status: "case-only" };
		if (hit) return { status: "exists", path: hit.path };
		const parent = parentOf(to);
		const folder = parent === "" ? null : this.findInsensitive(parent);
		if (folder && folder.kind === "file") return { status: "exists", path: folder.path };
		this.takeFailure();

		// Work out the rewrites while the links still resolve to the old path.
		const name = (to.split("/").pop() ?? to).replace(/\.md$/i, "");
		const linking = [...this.files.keys()].filter((f) => f !== from && f.toLowerCase().endsWith(".md") && this.links(f).resolved.includes(from));
		const next = new Map<string, string>();
		for (const file of linking) {
			const before = this.files.get(file) ?? "";
			const after = before.replace(/(!?\[\[)([^\]|#^]+)([^\]]*\]\])/g, (all, open: string, target: string, rest: string) =>
				this.linkpath(target.trim()) === from ? `${open}${name}${rest}` : all,
			);
			next.set(file, after);
		}
		const mtime = this.mtimes.get(from);
		this.files.delete(from);
		this.mtimes.delete(from);
		this.write(to, content, mtime);
		const rewritten: string[] = [];
		const unchanged: string[] = [];
		for (const [file, after] of next) {
			if (after === this.files.get(file)) {
				unchanged.push(file);
				continue;
			}
			this.write(file, after);
			rewritten.push(file);
		}
		this.moves.push({ from, to });
		if (this.loseNextMoveResult) {
			this.loseNextMoveResult = false;
			return { status: "moved", rewritten: null, unchanged: [] };
		}
		return { status: "moved", rewritten, unchanged };
	}
}

export interface FakeEditor {
	readonly path: string;
	buffer: string;
	dirty: boolean | "missing";
}
