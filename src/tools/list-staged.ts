// list_staged: what this session has staged and not submitted, and every review on
// disk that is still waiting for the user (design note, "Initial tool scope":
// "`list_staged` also lists pending reviews on disk").
//
// The overlays come from memory; no note is read. The pending reviews are those of this
// vault from every session, because a pending review holds its notes for all of them.
// The commands that open or discard a review are given for the user to run: only the
// user decides what happens to a review.

import { LIST_MAX_CHARS } from "../limits.js";
import { describePending, describeUnreadable, pendingReviews } from "../review/list.js";
import { ID_PLACEHOLDER } from "../review/launch.js";
import { fitLines, notice, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "list_staged";
export const description =
	"List the notes with staged edits (NOT yet applied) in this session, and the submitted reviews that are still waiting for the user, from any session.";

export const inputSchema = {};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Lines that fit in `max` characters, and a line saying how many were left out. */
function capped(lines: string[], max: number, what: string): string[] {
	const fit = fitLines(lines, max);
	return fit < lines.length ? [...lines.slice(0, fit), `(${lines.length - fit} more ${what} not shown)`] : lines;
}

export async function run(ctx: ToolContext): Promise<ToolResult> {
	const overlays = ctx.writes.staging.list();
	const staged =
		overlays.length === 0
			? "Nothing is staged in this session."
			: `Staged in this session, NOT applied and not submitted: ${plural(overlays.length, "note")}\n` +
				capped(
					overlays.map((o) => {
						const parts = [
							...(o.baseContent === null ? ["new note"] : []),
							...(o.edits > 0 || !o.move ? [plural(o.edits, "staged edit")] : []),
							...(o.move ? [`move to ${o.move.to}`] : []),
						];
						return `- ${o.path} (${parts.join(", ")})`;
					}),
					LIST_MAX_CHARS / 2,
					"notes",
				).join("\n");

	const { pending, unreadable, otherVaults } = await pendingReviews(ctx.reviews.dir, ctx.reviews.vault);
	const entries = [
		...describePending(pending, { now: new Date(), session: ctx.reviews.session }),
		...describeUnreadable(unreadable),
	];
	const reviews =
		entries.length === 0
			? "No submitted review is waiting for the user."
			: `Submitted reviews waiting for the user (pending), from any session: ${plural(pending.length, "review")}. ` +
				`Their notes can't be edited until each is confirmed or discarded.\n${capped(entries, LIST_MAX_CHARS / 2, "reviews").join("\n")}`;

	const lines: string[] = [];
	if (overlays.length > 0) lines.push("Staged edits are lost when the MCP restarts. Call submit_for_review to send them, or discard_staged to drop them.");
	if (pending.length > 0) {
		lines.push(
			`To open a review, the user runs: ${ctx.reviews.command(ID_PLACEHOLDER)}`,
			`To discard one without opening it, the user runs: ${ctx.reviews.discardCommand(ID_PLACEHOLDER)}`,
			"Only the user opens, confirms or discards a review: do not run these commands yourself.",
		);
	}
	if (otherVaults > 0) lines.push(`${plural(otherVaults, "pending review")} for other vaults ${otherVaults === 1 ? "is" : "are"} not listed.`);
	return lines.length > 0 ? ok(staged, reviews, notice(lines)) : ok(staged, reviews);
}
