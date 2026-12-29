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
import { fail, notice, ok, type ToolContext, type ToolResult } from "./context.js";

export const name = "submit_for_review";
export const description =
	"Submit every note with staged edits (NOT yet applied) to the user as one batch for review in the browser. Returns a review id at once; nothing is written until the user confirms.";

export const inputSchema = {};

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
	const list = batch.map((o) => `- ${o.path}${o.baseContent === null ? " (new note)" : ""}`);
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
