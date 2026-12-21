// An in-memory `VaultBackend` for unit tests. It behaves like the Obsidian CLI backend
// in the ways the gate and the tools depend on:
//
// - the index is exact-case, and lookups through `stat` ignore case
// - `readNote`, `properties`, `backlinks` and `outlinks` need the exact indexed path
// - `search` returns one entry per match, with the whole line
// - `list` is recursive and gives each file's modified time and size
// - `realpath` follows the symlinks it was told about
//
// It is not a model of Obsidian. Link resolution in particular is the simple case
// only: by name, or by a path suffix, with the shortest path winning.

import { parse as parseYaml } from "yaml";
import {
	BackendError, type FolderListing, type NoteContent, type Outlinks, type PathStat, type SearchHit,
	type VaultBackend,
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
}
