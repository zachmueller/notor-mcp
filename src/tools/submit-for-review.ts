// submit_for_review: send everything staged in this session to the user as one batch
// (design note, "Submit freezes a batch" and "Review is non-blocking").
//
// The overlays are copied into a review file under `reviewsDir` and the staging area is
// emptied, so edits staged afterwards go into the next batch. Then the detached review
// process is started, and the id comes back at once: the call never waits for the
// review. With nothing staged the answer is an explicit error, because after a restart
// of the MCP the transcript may still say that edits are staged.
//
// The result does not carry the page's URL. The page can write to the vault, so only
// the user should open it (the browser is opened for them).

import { createReview, type Review } from "../review/store.js";
import type { Holder } from "../review/held.js";
import { fail, notice, ok, reviewHolders, type ToolContext, type ToolResult } from "./context.js";

export const name = "submit_for_review";
export const description =
	"Submit every note with staged edits (NOT yet applied) to the user as one batch for review in the browser. Returns a review id at once; nothing is written until the user confirms.";

export const inputSchema = {};

/** " (new note)", " (move to X)", or both kinds of mark, for a note in a list. */
export function noteMarks(n: { baseContent: string | null; proposedContent: string; move?: { to: string } | undefined }): string {
	const marks: string[] = [];
	if (n.baseContent === null) marks.push("new note");
	if (n.move) marks.push(`${n.baseContent !== null && n.proposedContent === n.baseContent ? "" : "edits and "}move to ${n.move.to}`);
	return marks.length > 0 ? ` (${marks.join(", ")})` : "";
}

const afterConfirm = (id: string) =>
	`When the user confirms the review, a later notor-mcp response says so: then call get_review_result with review_id ${id}. Do not poll it in the meantime.`;

export async function run(ctx: ToolContext): Promise<ToolResult> {
	const staging = ctx.writes.staging;
	if (staging.size === 0) {
		return fail(
			"Nothing staged — overlays are lost when the MCP restarts; re-stage the edits. Staged edits live only in this " +
				"notor-mcp process, so any staged earlier in this conversation are gone and were never applied. Stage them again, " +
				"then call submit_for_review.",
		);
	}

	// A note that is in a pending review can't go into a second one (decided 2026-12-30):
	// the whole batch waits, so that two reviews never fight over one note.
	const held: Array<{ path: string; holders: Holder[] }> = [];
	try {
		for (const o of staging.list()) {
			for (const p of o.move ? [o.path, o.move.to] : [o.path]) {
				const holders = await reviewHolders(ctx, p);
				if (holders.length > 0) held.push({ path: p, holders });
			}
		}
	} catch (e) {
		return fail(`Nothing was submitted: notor-mcp could not check the pending reviews (${(e as Error).message}). The edits are still staged, NOT applied.`);
	}
	if (held.length > 0) {
		const lines = held.map((h) => `- ${h.path}: under review ${h.holders.map((x) => x.id).join(", ")}`);
		return {
			blocks: [
				`Nothing was submitted: ${held.length === 1 ? "a note" : `${held.length} notes`} in this batch ${held.length === 1 ? "is" : "are"} under review already, and a note can be in only one pending review.\n${lines.join("\n")}`,
				notice([
					"Everything is still staged, NOT applied. Either drop the staged edits of these notes with discard_staged (paths) and submit the rest, or wait until the user has confirmed or discarded those reviews.",
					"list_staged shows the pending reviews. Only the user opens, confirms or discards a review.",
				]),
			],
			isError: true,
		};
	}

	const batch = staging.takeAll();
	let review: Review;
	try {
		review = await createReview(ctx.reviews.dir, {
			version: 1,
			status: "pending",
			createdAt: new Date().toISOString(),
			session: ctx.reviews.session,
			vault: ctx.reviews.vault,
			notes: batch.map((o) => ({
				path: o.path,
				baseContent: o.baseContent,
				baseHash: o.baseHash,
				proposedContent: o.proposedContent,
				...(o.move ? { move: { ...o.move } } : {}),
			})),
			result: null,
		});
	} catch (e) {
		staging.restore(batch);
		ctx.log(`submit_for_review could not save the review: ${(e as Error).message}`);
		return fail(
			`Nothing was submitted: the review could not be saved (${(e as Error).message}). The edits are still staged, NOT applied.`,
		);
	}

	ctx.writes.submitted.add(review.id);
	// In the background: the submit never waits for it (decided 2026-12-30).
	void ctx.reviews.prune();
	const list = batch.map((o) => `- ${o.path}${noteMarks(o)}`);
	const head =
		`Submitted for review as ${review.id}: ${batch.length} note${batch.length === 1 ? "" : "s"}. NOT applied yet: ` +
		`nothing is written until the user confirms the review in the browser.\n${list.join("\n")}`;

	const launched = await ctx.reviews.launch(review.id);
	if (launched.status === "failed") {
		ctx.log(`review ${review.id}: ${launched.error}`);
		return ok(
			head,
			notice([
				`The review is saved, but its page did not start: ${launched.error}.`,
				`Ask the user to open it by running: ${ctx.reviews.command(review.id)}`,
				"Nothing is staged any more: edits made from now on go into a new batch.",
				afterConfirm(review.id),
			]),
		);
	}
	return ok(
		head,
		notice([
			ctx.reviews.opensBrowser
				? "The review page is open in the user's browser. Tell the user that the review is waiting for them; do not try to open or confirm it yourself."
				: `The review page is served, but no browser was opened (review.openBrowser is false in the config): its address is in ${ctx.reviews.servingFile(review.id)}. Tell the user; do not open or confirm it yourself.`,
			"Nothing is staged any more: edits made from now on go into a new batch.",
			afterConfirm(review.id),
		]),
	);
}
