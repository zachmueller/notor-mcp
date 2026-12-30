// discard_staged: drop staged edits of this session (design note, "Initial tool scope").
//
// With no `paths`, every overlay goes; with `paths`, only those notes' overlays. A path
// is matched as the write tools stage it (`.md` added, NFC), exactly or else by case.
// Nothing in the vault changes: a staged edit was never written. Submitted reviews are
// never touched, because only the user discards a review (on its page, or with
// `notor-mcp review --discard <id>`).

import { z } from "zod";
import { canonicalise } from "../paths.js";
import { fail, notice, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "discard_staged";
export const description =
	"Discard staged edits (NOT yet applied) in this session: those of the notes in `paths`, or all of them. Nothing in the vault changes. Submitted reviews are not affected.";

export const inputSchema = {
	paths: z
		.array(z.string())
		.optional()
		.describe("Notes whose staged edits to discard, relative to vault root. Omit to discard everything staged in this session."),
};

interface Args {
	paths?: string[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function run(ctx: ToolContext, args: Args): Promise<ToolResult> {
	const staging = ctx.writes.staging;
	if (args.paths !== undefined && args.paths.length === 0) {
		return fail("paths is empty. Name the notes whose staged edits to discard, or omit paths to discard all of them.");
	}
	if (staging.size === 0) {
		return ok("Nothing is staged in this session, so nothing was discarded. (Staged edits are also lost when the MCP restarts.)");
	}

	const wanted = args.paths ?? staging.list().map((o) => o.path);
	const dropped: string[] = [];
	const missed: string[] = [];
	for (const input of wanted) {
		const lexical = canonicalise(input, "note");
		if (!lexical.ok) {
			missed.push(`${input}: ${lexical.message}`);
			continue;
		}
		// After any staged edit of the note that is still running.
		const outcome = await staging.exclusive(lexical.path, async () => staging.remove(lexical.path));
		if (outcome === "ambiguous") {
			missed.push(`${input}: more than one staged note has this path in another case; give the path exactly`);
		} else if (outcome === undefined) {
			missed.push(`${input}: nothing is staged for it`);
		} else {
			ctx.writes.reads.forget(outcome.path);
			dropped.push(`- ${outcome.path}${outcome.baseContent === null ? " (new note)" : ""}${outcome.move ? ` (and its staged move to ${outcome.move.to})` : ""}`);
		}
	}

	const blocks: string[] = [];
	blocks.push(
		dropped.length > 0
			? `Discarded the staged edits of ${plural(dropped.length, "note")}. They were never applied, and nothing in the vault changed.\n${dropped.join("\n")}`
			: "Nothing was discarded.",
	);
	const lines = missed.map((m) => `Not discarded: ${m}.`);
	if (dropped.length > 0) lines.push("Read a note again before overwriting it with write_note.");
	if (lines.length > 0) blocks.push(notice(lines));
	return dropped.length === 0 ? { blocks, isError: true } : ok(...blocks);
}
