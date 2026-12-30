// Which repository a working directory belongs to, for get_note_context (design note,
// "Repo → notes mapping lives in the MCP config").
//
// A `cwd` is resolved to the repository's git common dir, so a linked worktree and any
// subfolder map like the main checkout. The common dir is found by reading files, not
// by running `git` (decided 2026-12-30): no binary, no PATH, and testable on a folder.
//
//   walk up from cwd to the first `.git`
//   `.git` is a folder          -> it is the common dir
//   `.git` is a file            -> "gitdir: <dir>" (a worktree or a submodule); that
//                                  dir's `commondir` file names the common dir,
//                                  relative to it; without one, the gitdir is it
//
// The repository's root is the parent of a common dir named `.git`. For any other
// layout (a bare repository, a separate git dir) it is the folder that holds `.git`.
// Outside git, the cwd itself is matched.

import { promises as fs } from "node:fs";
import path from "node:path";

export interface RepoRoot {
	/** The path a `repoNotes` key is matched against. */
	root: string;
	/** Where the walk found `.git`, when that is not `root`: a linked worktree's top folder. */
	worktree: string | null;
	/** False when no `.git` was found above the cwd. */
	inGit: boolean;
}

async function kind(p: string): Promise<"dir" | "file" | null> {
	try {
		const st = await fs.stat(p);
		return st.isDirectory() ? "dir" : "file";
	} catch {
		return null;
	}
}

/** The repository `cwd` is in, by its main root. `cwd` must be absolute and real (`fs.realpath`). */
export async function findRepoRoot(cwd: string): Promise<RepoRoot> {
	for (let dir = cwd; ; dir = path.dirname(dir)) {
		const dotGit = path.join(dir, ".git");
		const k = await kind(dotGit);
		if (k === "dir") return { root: dir, worktree: null, inGit: true };
		if (k === "file") {
			const common = await commonDirOf(dotGit);
			const root = common !== null && path.basename(common) === ".git" ? path.dirname(common) : dir;
			return { root, worktree: root === dir ? null : dir, inGit: true };
		}
		if (path.dirname(dir) === dir) return { root: cwd, worktree: null, inGit: false };
	}
}

/** The common dir a `.git` file points at, or null when the file is not one. */
async function commonDirOf(dotGitFile: string): Promise<string | null> {
	let text: string;
	try {
		text = await fs.readFile(dotGitFile, "utf8");
	} catch {
		return null;
	}
	const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
	if (!m?.[1]) return null;
	const gitdir = path.resolve(path.dirname(dotGitFile), m[1]);
	try {
		const common = (await fs.readFile(path.join(gitdir, "commondir"), "utf8")).trim();
		return path.resolve(gitdir, common);
	} catch {
		return gitdir;
	}
}

const isWithin = (child: string, parent: string) =>
	child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/**
 * The key of `mapping` that is `root` or its nearest ancestor, by whole path segments,
 * or null. `real` gives each key's real location (symlinks followed); `root` is real.
 */
export async function matchRepoKey(
	root: string,
	keys: readonly string[],
	real: (p: string) => Promise<string>,
): Promise<string | null> {
	let best: { key: string; length: number } | null = null;
	for (const key of keys) {
		const resolved = await real(key);
		if (!isWithin(root, resolved)) continue;
		if (!best || resolved.length > best.length) best = { key, length: resolved.length };
	}
	return best?.key ?? null;
}
