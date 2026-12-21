// The path gate. It turns a path that a tool was given into ONE canonical
// vault-relative path and decides what may happen there:
//
//   excluded   under `excludePaths`: the server acts as if it does not exist
//   approved   under `autoApprovePaths`: a write applies at once
//   gated      anywhere else: a write is staged for review
//   refused    not a path the server will touch at all (with the reason)
//
// Nothing writes yet, so today only `excluded` and `refused` change what a tool does.
//
// Order of the steps ("Path normalisation" in the design note):
//   1. lexical: NFC, `.md`, no absolute path, no `..`, no dot-prefixed segment
//   2. name resolution: a path that is not in the index is tried as a wikilink-style
//      name. An existing file that is not Markdown is refused.
//   3. `excludePaths`, matched on whole segments, ignoring case
//   4. symlinks: a path that really lives outside the vault is refused
//   5. `autoApprovePaths`, matched the same way
//   6. the result carries the path in the case Obsidian has indexed, which is what
//      every CLI call needs
//
// Step 6 is done together with step 2, because the index lookup returns the indexed
// case. Matching ignores case, so the order does not change any decision.

import path from "node:path";
import type { VaultBackend } from "./backend/types.js";
import { canonicalise, matchPrefix, type LexicalRefusal, type Prefix } from "./paths.js";

export interface GateConfig {
	autoApprovePaths: readonly Prefix[];
	excludePaths: readonly Prefix[];
}

export type RefusalReason =
	| LexicalRefusal
	/** The path names an existing file that is not a Markdown note. */
	| "not-markdown"
	/** A note was asked for and the path is a folder, or the other way round. */
	| "wrong-kind"
	/** The path resolves, through a symlink, to a place outside the vault. */
	| "outside-vault";

export type GateDecision =
	| {
			decision: "approved" | "gated";
			/** Canonical path, in the indexed case. Use this for every backend call. */
			path: string;
			/** Whether the index has it. A missing note is a valid target for a later create. */
			exists: boolean;
	  }
	| {
			decision: "excluded";
			path: string;
			/** The `excludePaths` entry that matched. */
			prefix: string;
			/** Where the path really is on disk, or null when that could not be found out. */
			realPath: string | null;
			message: string;
	  }
	| { decision: "refused"; reason: RefusalReason; message: string };

export interface CheckOptions {
	/**
	 * Try a path that is not in the index as a wikilink-style name. On by default, as
	 * in Notor. A tool that creates notes turns it off, so that a new note's path is
	 * never swapped for an existing note of the same name somewhere else.
	 */
	resolveNames?: boolean;
}

const isWithin = (child: string, parent: string) =>
	child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export class PathGate {
	constructor(
		private readonly config: GateConfig,
		private readonly backend: VaultBackend,
	) {}

	/** True when a vault path is under `excludePaths`. For filtering results. */
	isExcluded(vaultPath: string): boolean {
		return matchPrefix(vaultPath, this.config.excludePaths) !== null;
	}

	/** Gate a note path. */
	async checkNote(input: string, options: CheckOptions = {}): Promise<GateDecision> {
		const lexical = canonicalise(input, "note");
		if (!lexical.ok) return this.refuseLexical(input, lexical.reason, lexical.message);

		const stat = await this.backend.stat(lexical.path);
		if (stat.kind === "folder") {
			return (
				(await this.excludedByPath(stat.path)) ??
				{ decision: "refused", reason: "wrong-kind", message: `"${stat.path}" is a folder, not a note.` }
			);
		}
		if (stat.kind === "file") return this.decide(stat.path, true);

		// Not a note at that path. Is it another kind of file, or a name? An excluded
		// path is refused as excluded first, so that the refusal gives its real location.
		const notMarkdown = async (file: string): Promise<GateDecision> =>
			(await this.excludedByPath(file)) ?? {
				decision: "refused",
				reason: "not-markdown",
				message: `"${file}" is not a Markdown note. notor-mcp only works on notes (.md files).`,
			};
		if (lexical.bare !== lexical.path) {
			const bare = await this.backend.stat(lexical.bare);
			if (bare.kind === "file") return notMarkdown(bare.path);
		}
		if (options.resolveNames !== false) {
			const byName = await this.backend.resolveLinkpath(lexical.bare);
			if (byName !== null) {
				if (!byName.toLowerCase().endsWith(".md")) return notMarkdown(byName);
				return this.decide(byName, true);
			}
		}
		return this.decide(stat.path, false);
	}

	/** Gate a folder path. `""` is the vault root. */
	async checkFolder(input: string): Promise<GateDecision> {
		const lexical = canonicalise(input, "folder");
		if (!lexical.ok) return this.refuseLexical(input, lexical.reason, lexical.message);
		if (lexical.path === "") return { decision: "gated", path: "", exists: true };

		const stat = await this.backend.stat(lexical.path);
		if (stat.kind === "file") {
			return (
				(await this.excludedByPath(stat.path)) ??
				{ decision: "refused", reason: "wrong-kind", message: `"${stat.path}" is a file, not a folder.` }
			);
		}
		return this.decide(stat.path, stat.kind === "folder");
	}

	/** The `excluded` decision for a path. */
	private excluded(canonical: string, prefix: Prefix, realPath: string | null): GateDecision {
		return {
			decision: "excluded",
			path: canonical,
			prefix: prefix.display,
			realPath,
			message:
				`"${canonical}" is under "${prefix.display}", which notor-mcp is configured to leave alone (excludePaths).` +
				(realPath === null
					? ""
					: ` Its real location is ${realPath}: read it there with the built-in Read tool if you need it.`),
		};
	}

	/** Step 3 alone: `excluded` when the path is under `excludePaths`, otherwise null. */
	private async excludedByPath(canonical: string): Promise<GateDecision | null> {
		const byPath = matchPrefix(canonical, this.config.excludePaths);
		if (!byPath) return null;
		let realPath: string | null = null;
		try {
			realPath = await this.backend.realpath(canonical);
		} catch {
			// The refusal stands without the real location.
		}
		return this.excluded(canonical, byPath, realPath);
	}

	/** Steps 3 to 5 on a canonical path. */
	private async decide(canonical: string, exists: boolean): Promise<GateDecision> {
		const byPath = await this.excludedByPath(canonical);
		if (byPath) return byPath;

		// The safety net for a symlink that is not listed in `excludePaths`.
		const [real, realRoot] = await Promise.all([this.backend.realpath(canonical), this.backend.realpath("")]);
		if (!isWithin(real, realRoot)) {
			return {
				decision: "refused",
				reason: "outside-vault",
				message:
					`"${canonical}" is reached through a symlink and really is at ${real}, outside the vault. ` +
					`notor-mcp does not touch it. To have notor-mcp ignore that folder, add it to "excludePaths" in the config.`,
			};
		}
		// A symlink that stays inside the vault: the place it points to must agree with
		// the decision, or a link under an approved folder would open the rest of the
		// vault to unreviewed writes.
		const realRelative = path.relative(realRoot, real).split(path.sep).join("/");
		const byRealPath = matchPrefix(realRelative, this.config.excludePaths);
		if (byRealPath) return this.excluded(canonical, byRealPath, real);

		const approved =
			matchPrefix(canonical, this.config.autoApprovePaths) !== null &&
			matchPrefix(realRelative, this.config.autoApprovePaths) !== null;
		return { decision: approved ? "approved" : "gated", path: canonical, exists };
	}

	private async refuseLexical(input: string, reason: LexicalRefusal, message: string): Promise<GateDecision> {
		if (reason !== "absolute") return { decision: "refused", reason, message };
		// The likeliest mistake: the note's full path on disk. Say what the vault path is.
		let hint = "";
		try {
			const root = await this.backend.vaultRoot();
			const absolute = path.normalize(input.trim());
			if (isWithin(absolute, root) && absolute !== root) {
				hint = ` This one is inside the vault: use "${absolute.slice(root.length + 1)}".`;
			}
		} catch {
			// No hint without the vault root.
		}
		return { decision: "refused", reason, message: message + hint };
	}
}
