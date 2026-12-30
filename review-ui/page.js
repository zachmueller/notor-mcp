// The review page. Plain script, no build step: everything CodeMirror comes from the
// `NotorReview` global in the vendored bundle. Ported from
// spikes/06-codemirror-merge/page.js.
//
// It loads the notes from `review.json`, shows one merge view per note, and at Confirm
// posts each editor's text. Discard takes two clicks (the first one arms it for a few
// seconds) and posts only the page load's id.
//
// A note that changed on disk after its edits were staged arrives merged with the disk
// (`rebased`). Where changes overlap, it holds conflict marker blocks, and Confirm stays
// disabled while any note has an opening or closing marker line (their exact text comes
// from the server; a bare `=======` never counts, so a setext heading can't block). The
// hint above such a note says what to do; it is never part of the note's text. While a
// note holds a marker line, its chunks show no Accept / Reject buttons: Accept on a
// marker chunk copies the markers into the comparison base, so the page would then show
// them as if they were on disk. The buttons come back once the markers are gone, and
// Reject note stays. After Confirm or Discard no chunk shows them.
//
// A note can carry a proposed move (step 7): its card says where to, whether the old
// name goes into `aliases`, and which files link to it now (Obsidian rewrites their
// links at Confirm), with a Keep / Reject toggle for the move alone. Reject note
// rejects the edits and the move together. A note with a move and no edits shows "no
// content changes" instead of an editor. Confirm sends one keep flag per note.
//
// Comments (step 7): "Add comment" on a note opens a text box under its header, and
// "Comment on review" one in the header. Plain text, capped at the lengths the server
// gives; Confirm sends them with the result, Discard the review's comment only. They
// freeze with the editors, and a reload loses them, as it loses editor changes.
//
// While it is open, the page sends a heartbeat every 15 s, and `closing` when it goes
// away, so the review process can exit about a minute after the tab is closed. When a
// heartbeat can't reach the process, the process is gone: the page says so and can no
// longer confirm or discard. Text from the vault only ever goes into the editors and
// into `textContent`, never into HTML.

/* global NotorReview */

const nonce = document.body.dataset.nonce;
const container = document.getElementById("notes");
const confirmBtn = document.getElementById("confirm");
const discardBtn = document.getElementById("discard");
const statusEl = document.getElementById("status");
const reviewCommentToggle = document.getElementById("review-comment-toggle");
const reviewCommentBox = document.getElementById("review-comment");
const reviewCommentText = document.getElementById("review-comment-text");
const resultEl = document.getElementById("result");

const el = (tag, props = {}, ...children) => {
	const node = document.createElement(tag);
	Object.assign(node, props);
	node.append(...children);
	return node;
};
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

let reviews = [];
let loadId = null;
let reviewId = null;
let markers = null;

/** A text box with a character count. Returns it and the element to show or hide. */
function commentBox(max, placeholder, box = el("div", { className: "comment" }), area = el("textarea", { rows: 3, placeholder })) {
	area.maxLength = max;
	const count = box.querySelector(".count") ?? el("span", { className: "count" });
	const update = () => { count.textContent = area.value.length > 0 ? `${area.value.length} / ${max}` : ""; };
	area.addEventListener("input", update);
	if (!box.contains(area)) box.append(area, count);
	update();
	return { box, area };
}

/** A button that shows and hides a comment box, and says when a hidden one holds text. */
function commentToggle(button, box, area, label) {
	const sync = () => { button.textContent = !box.hidden ? "Hide comment" : area.value.trim() ? "Edit comment" : label; };
	button.addEventListener("click", () => {
		box.hidden = !box.hidden;
		sync();
		if (!box.hidden) area.focus();
	});
	area.addEventListener("input", sync);
	sync();
}

/** Whether a text still holds an opening or closing conflict marker line. */
const hasMarkers = (text) =>
	!!markers && text.split("\n").some((line) => {
		const l = line.endsWith("\r") ? line.slice(0, -1) : line;
		return l === markers.disk || l === markers.proposed;
	});

const CONFLICT_HINT =
	"This note changed on disk after the edits were staged, and some changes overlap. Resolve each block between the marker lines " +
	"(keep, combine or delete each side) and remove the markers, or Reject note. Confirm stays disabled until then, " +
	"and the Accept and Reject buttons come back once the markers are gone.";
let done = false;
let heartbeat = null;
const HEARTBEAT_MS = 15_000;

const post = (route, body, extra = {}) =>
	fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...extra });

function startHeartbeat() {
	heartbeat = setInterval(async () => {
		try {
			await post("heartbeat", { loadId });
		} catch {
			// The request did not reach the server: the review process has exited.
			gone();
		}
	}, HEARTBEAT_MS);
}

/**
 * The review process is gone: nothing more can be done on this page. After a lost
 * heartbeat nothing was written. After a Confirm that could not reach the process, it
 * is not known whether the process wrote anything before it went.
 */
function gone(duringConfirm = false) {
	if (done) return;
	finishPage();
	resultEl.hidden = false;
	resultEl.replaceChildren(
		duringConfirm
			? el("h2", { textContent: "The review process could not be reached, so it is not known whether anything was written." })
			: el("h2", { textContent: "This review is no longer served. Nothing was written." }),
		el("p", {
			textContent: duringConfirm
				? `notor-mcp review ${reviewId} says whether it was confirmed, and otherwise opens it again.`
				: `It is still pending. To open it again, run: notor-mcp review ${reviewId}`,
		}),
	);
	resultEl.scrollIntoView();
}

/** A request that never got an HTTP answer: fetch rejects with a TypeError. */
const unreachable = (e) => e instanceof TypeError;

addEventListener("pagehide", () => {
	if (loadId && !done) post("closing", { loadId }, { keepalive: true }).catch(() => {});
});

function refresh() {
	if (done) return;
	let undecided = 0;
	let blocked = 0;
	for (const r of reviews) {
		if (r.moveBtn) {
			r.moveBtn.textContent = r.moveKept ? "Reject move" : "Keep move";
			r.moveBox.classList.toggle("rejected", !r.moveKept);
			r.moveState.textContent = r.moveKept ? "" : "Rejected: the note stays where it is.";
		}
		if (r.note.problem) continue;
		if (r.moveOnly) {
			r.badge.textContent = r.moveKept ? "move kept" : "rejected: no change";
			r.badge.classList.toggle("rejected", !r.moveKept);
			continue;
		}
		const pending = r.api.pendingChunks();
		const doc = r.api.getDoc();
		const rejected = doc === r.note.original;
		const conflicted = hasMarkers(doc);
		if (conflicted) blocked++;
		else undecided += pending;
		r.badge.textContent = conflicted
			? "conflict markers left"
			: rejected
				? r.note.isNew ? "rejected: will not be created" : "rejected: no change"
				: r.unchanged ? "nothing left to change" : `${plural(pending, "chunk", "chunks")} undecided`;
		r.badge.classList.toggle("rejected", rejected && !conflicted);
		r.badge.classList.toggle("conflict", conflicted);
		r.section.classList.toggle("markers-left", conflicted);
	}
	confirmBtn.disabled = blocked > 0;
	confirmBtn.textContent =
		blocked > 0
			? `Confirm (resolve the conflict markers in ${plural(blocked, "note", "notes")} first)`
			: undecided > 0 ? `Confirm (${plural(undecided, "chunk", "chunks")} undecided, kept as proposed)` : "Confirm";
}

function render(data) {
	document.getElementById("title").textContent = `notor-mcp review ${data.id}`;
	document.title = `Review ${data.id}`;
	reviewId = data.id;
	statusEl.textContent = `${plural(data.notes.length, "note", "notes")}, submitted ${new Date(data.createdAt).toLocaleString()}`;
	loadId = data.loadId;
	markers = data.markers;
	reviews = data.notes.map((note) => {
		const badge = el("span", { className: "badge" });
		const rejectBtn = el("button", { textContent: "Reject note", disabled: !!note.problem });
		const bar = el("div", { className: "bar" }, el("span", { className: "path", textContent: note.path }));
		if (note.isNew) bar.append(el("span", { className: "badge new", textContent: "new note" }));
		const conflicts = note.rebased?.conflicts ?? 0;
		if (note.rebased) {
			bar.append(el("span", { className: "badge rebased", textContent: conflicts > 0 ? `rebased, ${plural(conflicts, "conflict", "conflicts")}` : "rebased" }));
		}
		const commentBtn = el("button", { textContent: "Add comment" });
		bar.append(badge, commentBtn, rejectBtn);
		const section = el("section", { className: "note" }, bar);
		const comment = commentBox(data.limits.noteComment, "A comment on this note (optional). Claude gets it with the result.");
		comment.box.hidden = true;
		section.append(comment.box);
		commentToggle(commentBtn, comment.box, comment.area, "Add comment");
		const moveOnly = !!note.move && !note.isNew && !note.rebased && note.proposed === note.original;
		const unchanged = !!note.rebased && note.proposed === note.original;
		const move = note.move ? moveBlock(note.move) : null;
		if (move) section.append(move.box);
		if (note.problem) {
			section.append(el("div", { className: "problem", textContent: note.problem }));
			badge.textContent = "will not be written";
		} else if (conflicts > 0) {
			section.append(el("div", { className: "hint", textContent: CONFLICT_HINT }));
		} else if (unchanged) {
			section.append(el("div", { className: "hint", textContent: "This note changed on disk after the edits were staged, and the note on disk already has every proposed change: nothing is left to write." }));
		} else if (note.rebased) {
			section.append(el("div", { className: "hint", textContent: "This note changed on disk after the edits were staged. The proposed changes are shown merged with the note as it is now." }));
		}
		container.append(section);
		let api;
		if (moveOnly) {
			section.append(el("div", { className: "hint", textContent: "No content changes: only the move." }));
			api = { getDoc: () => note.original, pendingChunks: () => 0, rejectAll() {}, freeze() {} };
		} else {
			const host = el("div");
			section.append(host);
			api = NotorReview.createNoteReview(host, {
				original: note.original,
				proposed: note.proposed,
				nonce,
				readOnly: !!note.problem,
				onChange: refresh,
			});
		}
		const r = { note, api, badge, rejectBtn, section, unchanged, moveOnly, commentBtn, commentArea: comment.area, moveKept: !!note.move, moveBtn: move?.button, moveBox: move?.box, moveState: move?.state };
		rejectBtn.addEventListener("click", () => { api.rejectAll(); r.moveKept = false; refresh(); });
		move?.button.addEventListener("click", () => { r.moveKept = !r.moveKept; refresh(); });
		return r;
	});
	commentBox(data.limits.reviewComment, "", reviewCommentBox, reviewCommentText);
	commentToggle(reviewCommentToggle, reviewCommentBox, reviewCommentText, "Comment on review");
	reviewCommentToggle.disabled = false;
	discardBtn.disabled = false;
	refresh();
	startHeartbeat();
}

/** A note's proposed move: where to, the alias, the linking files, and its Keep / Reject button. */
function moveBlock(move) {
	const button = el("button", { textContent: "Reject move" });
	const state = el("span", { className: "move-state" });
	const head = el("div", { className: "move-head" }, el("span", { textContent: "Move to " }), el("code", { textContent: move.to }), button, state);
	const box = el("div", { className: "move" }, head);
	if (move.alias) box.append(el("div", {}, "Adds ", el("code", { textContent: move.alias }), " to its aliases, so links by the old name still work."));
	if (move.problem) box.append(el("div", { className: "problem", textContent: move.problem }));
	if (move.backlinks === null) {
		box.append(el("div", { textContent: "The files that link to it could not be read." }));
	} else if (move.backlinks.length === 0) {
		box.append(el("div", { textContent: "No other file links to it." }));
	} else {
		const list = el("ul");
		for (const b of move.backlinks) list.append(el("li", {}, el("code", { textContent: b.path }), b.real ? ` (really ${b.real})` : ""));
		box.append(el("details", {},
			el("summary", { textContent: `${plural(move.backlinks.length, "file links", "files link")} to it now. Obsidian rewrites those links at Confirm.` }),
			list));
	}
	return { box, button, state };
}

/** After Confirm or Discard: nothing on the page can change any more. */
function finishPage() {
	done = true;
	clearInterval(heartbeat);
	for (const r of reviews) {
		r.api.freeze();
		r.rejectBtn.disabled = true;
		r.commentBtn.disabled = true;
		r.commentArea.readOnly = true;
		if (r.moveBtn) r.moveBtn.disabled = true;
	}
	reviewCommentToggle.disabled = true;
	reviewCommentText.readOnly = true;
	confirmBtn.disabled = true;
	discardBtn.disabled = true;
	disarm();
	statusEl.textContent = "";
}

function showResult(body) {
	resultEl.hidden = false;
	resultEl.replaceChildren(el("h2", { textContent: "Confirmed. You can close this tab." }));
	const list = el("ul");
	for (const n of body.notes) {
		const line = n.moveOnly
			? el("li", {}, `${n.path}: no content changes`)
			: el("li", {}, el("span", { className: `s-${n.status}`, textContent: n.status }), ` ${n.path}${n.rebased ? " (rebased)" : ""}`);
		if (n.unchanged) line.append(el("div", { textContent: "Nothing written: the note on disk already had every proposed change." }));
		if (n.reason) line.append(el("div", { textContent: n.reason }));
		if (n.warning) line.append(el("div", { textContent: n.warning }));
		if (n.move) {
			const m = n.move;
			const what = m.status === "applied" ? "moved" : m.status === "rejected" ? "move rejected" : "move failed";
			const more = [m.reason, m.alias ? `alias: ${m.alias}` : "", m.warning].filter(Boolean).join("; ");
			const where = m.status === "applied" ? ` to ${m.to}` : `: ${m.to}`;
			line.append(el("div", {}, el("span", { className: `s-${m.status}`, textContent: what }), `${where}${more ? `: ${more}` : ""}`));
		}
		list.append(line);
	}
	resultEl.append(list);
	if (body.saveError) resultEl.append(el("p", { className: "error", textContent: body.saveError }));
	resultEl.scrollIntoView();
}

const DISCARD_LABEL = "Discard review";
let armedTimer = null;
function disarm() {
	clearTimeout(armedTimer);
	armedTimer = null;
	discardBtn.classList.remove("armed");
	discardBtn.textContent = DISCARD_LABEL;
}

discardBtn.addEventListener("click", async () => {
	if (armedTimer === null) {
		discardBtn.classList.add("armed");
		discardBtn.textContent = "Really discard? Nothing will be written";
		armedTimer = setTimeout(disarm, 5000);
		return;
	}
	disarm();
	discardBtn.disabled = true;
	confirmBtn.disabled = true;
	statusEl.textContent = "Discarding…";
	try {
		const res = await post("discard", { loadId, comment: reviewCommentText.value });
		if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
		finishPage();
		discardBtn.textContent = "Discarded";
		resultEl.hidden = false;
		resultEl.replaceChildren(
			el("h2", { textContent: "Discarded. Nothing was written, and the notes are free for new edits. You can close this tab." }),
		);
		resultEl.scrollIntoView();
	} catch (e) {
		statusEl.textContent = "";
		if (unreachable(e)) return gone(true);
		statusEl.append(el("span", { className: "error", textContent: `Discard failed: ${e.message}` }));
		discardBtn.disabled = false;
		refresh();
	}
});

confirmBtn.addEventListener("click", async () => {
	disarm();
	confirmBtn.disabled = true;
	discardBtn.disabled = true;
	statusEl.textContent = "Writing…";
	try {
		const res = await post("confirm", {
			loadId,
			finals: reviews.map((r) => r.api.getDoc()),
			moves: reviews.map((r) => !r.note.move || r.moveKept),
			comments: reviews.map((r) => r.commentArea.value),
			comment: reviewCommentText.value,
		});
		if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
		const body = await res.json();
		finishPage();
		confirmBtn.textContent = "Confirmed";
		showResult(body);
	} catch (e) {
		statusEl.textContent = "";
		if (unreachable(e)) return gone(true);
		statusEl.append(el("span", { className: "error", textContent: `Confirm failed: ${e.message}` }));
		discardBtn.disabled = false;
		refresh();
	}
});

fetch("review.json")
	.then((res) => {
		if (!res.ok) throw new Error(`${res.status}`);
		return res.json();
	})
	.then(render)
	.catch((e) => {
		statusEl.textContent = "";
		statusEl.append(el("span", { className: "error", textContent: `Could not load the review: ${e.message}` }));
	});
