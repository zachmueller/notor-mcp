// get_review_result: what the user did with a submitted review (design note, "Review
// result returned to Claude is per note" and "Review is non-blocking").
//
// It reads the review file, so it works from any session and after a restart. A
// confirmed review gives one line per note (status, and the reason for a `failed`
// one), then the proposed-to-written diff of each `modified` note, then a hint per
// status that occurs. A discarded one says when and how, and that nothing was written.
// A pending one says whether its page is open and gives the command that opens it, and
// tells Claude not to poll.
//
// The whole result stays under `REVIEW_RESULT_MAX_CHARS`. A diff that does not fit is
// cut at a line, and the result says so and points at `read_note` for the note as
// written. Reading a confirmed or discarded result ends this session's notice for it.

import { z } from "zod";
import { REVIEW_RESULT_MAX_CHARS } from "../limits.js";
import { readReview, readServing, REVIEW_ID, ReviewFileError, type NoteResult, type Review, type ReviewResult } from "../review/store.js";
import { fail, fitLines, notice, ok, type ToolContext, type ToolResult } from "./context.js";
import { noteMarks } from "./submit-for-review.js";

export const name = "get_review_result";
export const description =
	"Get the result of a review submitted with submit_for_review: per note applied, modified (with the user's changes as a diff), rejected or failed (with the reason); or that the user discarded it; or pending if the user has not confirmed it yet.";

export const inputSchema = {
	review_id: z.string().describe("The review id that submit_for_review returned, e.g. r-7k2f."),
};

interface Args {
	review_id: string;
}

export async function run(ctx: ToolContext, args: Args): Promise<ToolResult> {
	const id = args.review_id.trim();
	if (!REVIEW_ID.test(id)) return fail(`"${args.review_id}" is not a review id. Review ids look like r-7k2f.`);

	let review: Review | null;
	try {
		review = await readReview(ctx.reviews.dir, id);
	} catch (e) {
		if (e instanceof ReviewFileError) return fail(`Review ${id} could not be read: ${e.message}`);
		throw e;
	}
	if (review === null) {
		return fail(`There is no review ${id} in ${ctx.reviews.dir}. Confirmed and discarded reviews are removed 14 days after they were finished.`);
	}
	if (review.vault !== ctx.reviews.vault) {
		return fail(`Review ${id} is for the vault "${review.vault}", and this server serves "${ctx.reviews.vault}".`);
	}
	if (review.status === "pending") return pending(ctx, review);
	if (review.status === "discarded") {
		ctx.writes.submitted.forget(id);
		return discarded(review);
	}
	if (review.result === null) return fail(`Review ${id} is marked ${review.status} but holds no result.`);
	ctx.writes.submitted.forget(id);
	return confirmed(review, review.result);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function pending(ctx: ToolContext, review: Review): Promise<ToolResult> {
	const list = review.notes.map((n) => `- ${n.path}${noteMarks(n)}`);
	const serving = await readServing(ctx.reviews.dir, review.id);
	return ok(
		`Review ${review.id} is pending: the user has not confirmed it yet, and nothing in it has been written. ` +
			`Submitted ${review.createdAt}, ${plural(review.notes.length, "note")}:\n${list.join("\n")}`,
		notice([
			serving
				? `Its page is open in the user's browser (review process ${serving.pid}).`
				: "Its page is not open. The review stays pending until the user opens and confirms it, or discards it.",
			`To open it, the user runs: ${ctx.reviews.command(review.id)}`,
			"Do not call get_review_result again until a notor-mcp response says the review is confirmed, or the user says it is done. Do not open or confirm the page yourself.",
		]),
	);
}

function discarded(review: Review): ToolResult {
	const how = review.discarded?.by === "command" ? "from the command line" : "on the review page";
	const list = review.notes.map((n) => `- ${n.path}${noteMarks(n)}`);
	const comment = review.discarded?.comment;
	return ok(
		`Review ${review.id} was discarded by the user at ${review.discarded?.at ?? "an unknown time"}, ${how}. ` +
			`Nothing in it was written.${comment ? `\nThe user's comment on the review:\n${quoted(comment, "")}\n` : " "}` +
			`${plural(review.notes.length, "note")}:\n${list.join("\n")}`,
		notice([
			"discarded: the user dropped the whole review. Do not stage these edits again unless the user asks.",
			...(comment ? [COMMENT_HINT] : []),
		]),
	);
}

/** The line under a note for its proposed move. */
function moveLine(m: NonNullable<NoteResult["move"]>): string {
	switch (m.status) {
		case "applied": {
			const links = m.rewritten === null || m.rewritten === undefined
				? "which links were rewritten is not known"
				: m.rewritten === 0 ? "no other file's links had to change" : `links rewritten in ${plural(m.rewritten, "file")}`;
			const alias = m.alias ? `; alias: ${m.alias}` : "";
			const warning = m.warning ? ` (${m.warning})` : "";
			return `    move to ${m.to}: moved (${links}${alias})${warning}`;
		}
		case "rejected":
			return `    move to ${m.to}: rejected, not moved`;
		case "failed":
			return `    move to ${m.to}: failed, not moved: ${m.reason ?? "no reason recorded"}`;
	}
}

const MOVE_HINTS: Record<NonNullable<NoteResult["move"]>["status"], string> = {
	applied: "moved: the note is at its new path now; use that path for it.",
	rejected: "move rejected: the user did not want the note moved. Do not propose the move again unless the user asks.",
	failed: "move failed: the note is still at its old path. Check both paths with read_note, and ask the user whether to stage the move again.",
};

/** A comment, quoted line by line under `indent`, so it can't be read as part of the list. */
const quoted = (comment: string, indent: string) => comment.split("\n").map((l) => `${indent}> ${l}`).join("\n");

function noteLine(n: NoteResult): string {
	const lines = [contentLine(n)];
	if (n.move) lines.push(moveLine(n.move));
	if (n.comment) lines.push("    The user's comment on this note:", quoted(n.comment, "    "));
	return lines.join("\n");
}

const COMMENT_HINT = "comments: these are the user's own words on this review. Follow what they ask for.";

function contentLine(n: NoteResult): string {
	const warning = n.warning ? ` (${n.warning})` : "";
	const rebased = n.rebased ? ", rebased onto changes made on disk after staging" : "";
	if (n.moveOnly) return `- ${n.path}: no content changes`;
	switch (n.status) {
		case "applied":
			return n.unchanged
				? `- ${n.path}: applied${rebased}; nothing written, the note on disk already had every proposed change`
				: `- ${n.path}: applied as proposed${rebased}${n.diff ? " (diff below)" : ""}${warning}`;
		case "modified":
			return `- ${n.path}: modified by the user${rebased} (diff below)${warning}`;
		case "rejected":
			return `- ${n.path}: rejected${rebased}, nothing written`;
		case "failed":
			return `- ${n.path}: failed${rebased}, nothing written: ${n.reason ?? "no reason recorded"}`;
	}
}

const HINTS: Record<NoteResult["status"], string> = {
	applied: "applied: written exactly as proposed.",
	modified: "modified: the diff shows what the user changed in the proposed text before it was written. Keep the user's version; do not put the proposed text back.",
	rejected: "rejected: the user did not want the change. Do not propose it again unless the user asks.",
	failed: "failed: nothing was written for that note. Read it again with read_note, and ask the user whether to stage the edits again.",
};

const REBASED_HINT =
	"rebased: the note had changed on disk after the edits were staged, and the review merged them with those changes. Its diff, against your proposal, shows the changes on disk as well as the user's.";

function confirmed(review: Review, result: ReviewResult): ToolResult {
	const results = result.notes;
	// Comments are part of the head, which is never cut: diffs give way first (decided 2026-12-30).
	const overall = result.comment ? `\nThe user's comment on the whole review:\n${quoted(result.comment, "")}\n` : " ";
	const head =
		`Review ${review.id} was confirmed by the user at ${result.confirmedAt}.${overall}` +
		`${plural(results.length, "note")}:\n${results.map(noteLine).join("\n")}`;
	const statuses = (["applied", "modified", "rejected", "failed"] as const).filter((s) => results.some((n) => n.status === s && !n.moveOnly));
	const hints = statuses.map((s) => HINTS[s]);
	if (results.some((n) => n.rebased)) hints.push(REBASED_HINT);
	for (const s of ["applied", "rejected", "failed"] as const) if (results.some((n) => n.move?.status === s)) hints.push(MOVE_HINTS[s]);
	if (result.comment || results.some((n) => n.comment)) hints.push(COMMENT_HINT);

	// Diffs share what is left of the budget, in order. A cut is reported in the notice.
	const diffs: string[] = [];
	const cuts: string[] = [];
	let budget = REVIEW_RESULT_MAX_CHARS - head.length - hints.join("\n").length - 600;
	for (const n of results) {
		if (n.diff === undefined) continue;
		const title = `Diff for ${n.path}, from the proposed text to what was written:\n`;
		const lines = n.diff.replace(/\n$/, "").split("\n");
		const room = budget - title.length;
		// `fitLines` always takes the first line, so check that it fits on its own.
		const fit = room > 200 && (lines[0] ?? "").length <= room ? fitLines(lines, room) : 0;
		if (fit === 0) {
			cuts.push(`The diff for ${n.path} is not shown (the result would be too long). read_note shows the note as written.`);
			continue;
		}
		const block = `${title}${lines.slice(0, fit).join("\n")}`;
		diffs.push(block);
		budget -= block.length;
		if (fit < lines.length) {
			cuts.push(`The diff for ${n.path} was cut after ${fit} of ${lines.length} lines. read_note shows the note as written.`);
		}
	}
	return ok(head, ...diffs, notice([...cuts, ...hints]));
}
