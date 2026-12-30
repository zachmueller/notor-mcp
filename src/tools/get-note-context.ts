// get_note_context: which vault notes belong to the code repository Claude is working
// in (design note, "Repo → notes mapping lives in the MCP config"). Not a Notor tool.
//
// `cwd` is resolved to its repository's main root (repo.ts), so a worktree or a
// subfolder maps like the main checkout. A `repoNotes` key matches that root or an
// ancestor of it, by path segment after following symlinks on both sides, and the
// longest match wins, so one key for a workspace folder covers every repo inside it.
// With no match it says so and asks Claude not to guess (decided 2026-12-30).
//
// Each mapped entry says whether it is a note or a folder, whether it exists, and what
// a write there does (applied at once, staged, excluded). A folder lists its most
// recently modified notes.

import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { realpathAllowMissing } from "../backend/obsidian-cli.js";
import type { GateDecision } from "../gate.js";
import { canonicalise } from "../paths.js";
import { findRepoRoot, matchRepoKey } from "../repo.js";
import { fail, fitLines, notice, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "get_note_context";
export const description =
	"Find the vault notes that the notor-mcp config maps to a code repository (repoNotes). Pass your working directory as cwd: a git worktree or a subfolder maps like the main checkout.";

export const inputSchema = {
	cwd: z.string().optional().describe("Your working directory, as an absolute path. Defaults to the notor-mcp server's own working directory."),
};

export interface Args {
	cwd?: string | undefined;
}

/** How much of the result the folders' note lists may take, together. */
export const CONTEXT_LIST_CHARS = 12_000;

const what = (d: Extract<GateDecision, { decision: "approved" | "gated" }>) =>
	d.decision === "approved" ? "writes apply at once" : "writes are staged for the user's review";

export async function run(ctx: ToolContext, args: Args): Promise<ToolResult> {
	const given = args.cwd?.trim();
	if (given && !path.isAbsolute(given)) return fail(`cwd must be an absolute path, such as your working directory; got "${args.cwd}".`);
	const cwd = given || (ctx.cwd ?? (() => process.cwd()))();
	let real: string;
	try {
		real = await fs.realpath(cwd);
	} catch {
		return fail(`The folder ${cwd} does not exist.`);
	}
	const notes: string[] = given ? [] : [`No cwd was given, so the notor-mcp server's working directory was used: ${cwd}. Pass yours as cwd.`];
	const repo = await findRepoRoot(real);
	const mapping = ctx.repoNotes ?? {};
	const key = await matchRepoKey(repo.root, Object.keys(mapping), realpathAllowMissing);
	const where = repo.worktree ? `${repo.worktree} (a worktree of ${repo.root})` : repo.inGit ? repo.root : `${repo.root} (not in a git repository)`;
	if (key === null) {
		return ok(
			`No mapping for ${where}: no note is mapped to this repository. Ask the user which note to update; don't guess.`,
			notice([...notes, `The mapping is "repoNotes" in the notor-mcp config. Don't edit the config yourself: ask the user.`]),
		);
	}

	const lines = [`${where} maps to these vault notes, through "${key}" in repoNotes:`];
	let budget = CONTEXT_LIST_CHARS;
	for (const entry of mapping[key] ?? []) {
		const out = await describe(ctx, entry, budget);
		budget -= out.listed;
		lines.push(...out.lines);
	}
	return notes.length > 0 ? ok(lines.join("\n"), notice(notes)) : ok(lines.join("\n"));
}

/** One mapped entry: a note or a folder, and for a folder its newest notes, within `budget` characters. */
async function describe(ctx: ToolContext, entry: string, budget: number): Promise<{ lines: string[]; listed: number }> {
	const lexical = canonicalise(entry, "note");
	const asFolder = entry.trim().endsWith("/") || (lexical.ok && lexical.bare !== lexical.path && (await ctx.backend.stat(lexical.bare)).kind === "folder");
	if (!asFolder) {
		const d = await ctx.gate.checkNote(entry, { resolveNames: false });
		if (d.decision === "excluded") return { lines: [`- ${d.path} (note): excluded (excludePaths), notor-mcp leaves it alone`], listed: 0 };
		if (d.decision === "refused") return { lines: [`- ${entry}: ${d.message}`], listed: 0 };
		return { lines: [`- ${d.path} (note${d.exists ? "" : ", does not exist yet"}): ${what(d)}`], listed: 0 };
	}
	const d = await ctx.gate.checkFolder(entry);
	if (d.decision === "excluded") return { lines: [`- ${d.path}/ (folder): excluded (excludePaths), notor-mcp leaves it alone`], listed: 0 };
	if (d.decision === "refused") return { lines: [`- ${entry}: ${d.message}`], listed: 0 };
	const head = `- ${d.path}/ (folder${d.exists ? "" : ", does not exist yet"}): ${what(d)}`;
	if (!d.exists) return { lines: [head], listed: 0 };
	const listing = await ctx.backend.list(d.path);
	const files = (listing?.files ?? [])
		.filter((f) => f.path.toLowerCase().endsWith(".md") && !ctx.gate.isExcluded(f.path))
		.sort((a, b) => b.mtime - a.mtime);
	if (files.length === 0) return { lines: [head, "  (no notes in it yet)"], listed: 0 };
	const items = files.map((f) => `  - ${f.path} (modified ${new Date(f.mtime).toISOString().slice(0, 10)})`);
	const shown = budget > 200 ? fitLines(items, budget) : 0;
	const lines = [`${head}. Its notes, most recently modified first:`, ...items.slice(0, shown)];
	if (shown < items.length) lines.push(`  (${items.length - shown} more: list_vault with path "${d.path}" and recursive true lists them)`);
	return { lines, listed: items.slice(0, shown).join("\n").length };
}
