// The review page. Plain script, no build step: everything CodeMirror comes from the
// `NotorReview` global in the vendored bundle. Ported from
// spikes/06-codemirror-merge/page.js.
//
// It loads the notes from `review.json`, shows one merge view per note, and at Confirm
// posts each editor's text. Discard takes two clicks (the first one arms it for a few
// seconds) and posts only the page load's id.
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
	for (const r of reviews) {
		if (r.note.problem) continue;
		const pending = r.api.pendingChunks();
		undecided += pending;
		const doc = r.api.getDoc();
		const rejected = doc === r.note.original;
		r.badge.textContent = rejected ? (r.note.isNew ? "rejected: will not be created" : "rejected: no change") : `${plural(pending, "chunk", "chunks")} undecided`;
		r.badge.classList.toggle("rejected", rejected);
	}
	confirmBtn.textContent = undecided > 0 ? `Confirm (${plural(undecided, "chunk", "chunks")} undecided, kept as proposed)` : "Confirm";
}

function render(data) {
	document.getElementById("title").textContent = `notor-mcp review ${data.id}`;
	document.title = `Review ${data.id}`;
	reviewId = data.id;
	statusEl.textContent = `${plural(data.notes.length, "note", "notes")}, submitted ${new Date(data.createdAt).toLocaleString()}`;
	loadId = data.loadId;
	reviews = data.notes.map((note) => {
		const badge = el("span", { className: "badge" });
		const rejectBtn = el("button", { textContent: "Reject note", disabled: !!note.problem });
		const bar = el("div", { className: "bar" }, el("span", { className: "path", textContent: note.path }));
		if (note.isNew) bar.append(el("span", { className: "badge new", textContent: "new note" }));
		bar.append(badge, rejectBtn);
		const section = el("section", { className: "note" }, bar);
		if (note.problem) {
			section.append(el("div", { className: "problem", textContent: note.problem }));
			badge.textContent = "will not be written";
		}
		const host = el("div");
		section.append(host);
		container.append(section);
		const api = NotorReview.createNoteReview(host, {
			original: note.original,
			proposed: note.proposed,
			nonce,
			readOnly: !!note.problem,
			onChange: refresh,
		});
		rejectBtn.addEventListener("click", () => { api.rejectAll(); refresh(); });
		return { note, api, badge, rejectBtn };
	});
	confirmBtn.disabled = false;
	discardBtn.disabled = false;
	refresh();
	startHeartbeat();
}

/** After Confirm or Discard: nothing on the page can change any more. */
function finishPage() {
	done = true;
	clearInterval(heartbeat);
	for (const r of reviews) { r.api.freeze(); r.rejectBtn.disabled = true; }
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
		const line = el("li", {}, el("span", { className: `s-${n.status}`, textContent: n.status }), ` ${n.path}`);
		if (n.reason) line.append(el("div", { textContent: n.reason }));
		if (n.warning) line.append(el("div", { textContent: n.warning }));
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
		const res = await post("discard", { loadId });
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
		confirmBtn.disabled = false;
	}
});

confirmBtn.addEventListener("click", async () => {
	disarm();
	confirmBtn.disabled = true;
	discardBtn.disabled = true;
	statusEl.textContent = "Writing…";
	try {
		const res = await post("confirm", { loadId, finals: reviews.map((r) => r.api.getDoc()) });
		if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
		const body = await res.json();
		finishPage();
		confirmBtn.textContent = "Confirmed";
		showResult(body);
	} catch (e) {
		statusEl.textContent = "";
		if (unreachable(e)) return gone(true);
		statusEl.append(el("span", { className: "error", textContent: `Confirm failed: ${e.message}` }));
		confirmBtn.disabled = false;
		discardBtn.disabled = false;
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
