// Spike 06: the review page. Plain script, no build step: everything CodeMirror
// comes from the `NotorReview` global in the vendored bundle.
//
// `?selftest=1` runs the checks at the bottom and POSTs the outcome to `result`.

/* global NotorReview */

const nonce = document.body.dataset.nonce;
const cspViolations = [];
document.addEventListener("securitypolicyviolation", (e) => {
	cspViolations.push(`${e.violatedDirective} ${e.blockedURI || ""} ${e.sourceFile || ""}:${e.lineNumber || ""}`.trim());
});

// Synthetic review content.
const ORIGINAL = [
	"# Vault tools",
	"",
	"The server exposes read and write tools for one vault.",
	"",
	"## Reads",
	"",
	"Reads never touch the staging overlay unless a note has staged edits.",
	"",
	"## Writes",
	"",
	"Writes outside approved paths are applied after review.",
	"This sentence will be deleted by the proposal.",
	"",
	"Approved paths are configured per vault.",
	"",
	"## Notes",
	"",
	"Nothing else to say here.",
	"",
].join("\n");

const PROPOSED = ORIGINAL
	.replace("read and write tools for one vault", "read, search, and write tools for exactly one vault")
	.replace("This sentence will be deleted by the proposal.\n", "")
	.replace("## Notes\n", "## Moves\n\nMoves are staged like edits and reviewed in the same page.\n\n## Notes\n");

const CONFLICTED = [
	"# Other note",
	"",
	"<<<<<<< disk",
	"The line as it is on disk now.",
	"=======",
	"The line as the proposal wants it.",
	">>>>>>> proposed",
	"",
	"Unrelated text.",
	"",
].join("\n");

const notes = [
	{ path: "notes/vault-tools.md", original: ORIGINAL, proposed: PROPOSED },
	{ path: "notes/other-note.md", original: CONFLICTED.replace(/<<<<<<< disk\n|=======\n.*\n>>>>>>> proposed\n/g, ""), proposed: CONFLICTED, rebased: true },
	{ path: "notes/new-note.md", original: "", proposed: "# New note\n\nCreated by the proposal.\n" },
];

const reviews = [];
const container = document.getElementById("notes");
const confirmBtn = document.getElementById("confirm");

function refresh() {
	let blocked = false;
	for (const r of reviews) {
		const conflict = r.api.hasConflictMarkers();
		blocked ||= conflict;
		r.badge.textContent = conflict ? "conflict markers" : `${r.api.pendingChunks()} undecided`;
		r.badge.classList.toggle("conflict", conflict);
	}
	confirmBtn.disabled = blocked;
}

for (const note of notes) {
	const section = document.createElement("section");
	section.className = "note";
	const bar = document.createElement("div");
	bar.className = "bar";
	const pathEl = document.createElement("span");
	pathEl.className = "path";
	pathEl.textContent = note.path + (note.rebased ? "  (rebased)" : "");
	const badge = document.createElement("span");
	badge.className = "badge";
	const rejectBtn = document.createElement("button");
	rejectBtn.textContent = "Reject note";
	bar.append(pathEl, badge, rejectBtn);
	const host = document.createElement("div");
	section.append(bar, host);
	container.append(section);
	const api = NotorReview.createNoteReview(host, { original: note.original, proposed: note.proposed, nonce });
	rejectBtn.addEventListener("click", () => { api.rejectAll(); refresh(); });
	// Re-evaluate badges after any edit or chunk decision.
	new MutationObserver(refresh).observe(host, { childList: true, subtree: true, characterData: true });
	reviews.push({ note, api, badge, host, section });
}
refresh();

confirmBtn.addEventListener("click", () => {
	const final = reviews.map((r) => ({ path: r.note.path, content: r.api.getDoc() }));
	document.getElementById("result").textContent = JSON.stringify(final, null, 2);
});

// ── Self-test ────────────────────────────────────────────────────────────────────

const tick = () => new Promise((r) => setTimeout(r, 50));

async function selftest() {
	const checks = [];
	const check = (name, pass, detail = "") => checks.push({ name, pass: !!pass, detail: String(detail) });
	const first = reviews[0];
	const { api, host } = first;
	const buttons = (name) => [...host.querySelectorAll(`.cm-chunkButtons button[name="${name}"]`)];
	const press = (el) => {
		// The merge controls act on mousedown.
		el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
		el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
		el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
	};

	check("bundle exposes the NotorReview global", typeof NotorReview.createNoteReview === "function");
	check("three editors on one page", document.querySelectorAll(".cm-editor").length === 3);
	check("note 1 starts with 3 chunks", api.pendingChunks() === 3, api.pendingChunks());
	check("document starts as the proposed content", api.getDoc() === PROPOSED);
	check(
		"each chunk has an Accept and a Reject button",
		buttons("accept").length === 3 && buttons("reject").length === 3,
		`accept=${buttons("accept").length} reject=${buttons("reject").length}`,
	);
	check("deleted original text is rendered inline", host.querySelectorAll(".cm-deletedChunk").length >= 2, host.querySelectorAll(".cm-deletedChunk").length);

	// Chunk granularity: how far apart must two changes be to get separate buttons?
	const probe = (a, b) => {
		const el = document.createElement("div");
		const r = NotorReview.createNoteReview(el, { original: a, proposed: b, nonce });
		const n = r.pendingChunks();
		r.destroy();
		return n;
	};
	const lines = ["alpha one", "bravo two", "charlie three", "delta four", "echo five", ""];
	const change = (...idx) => lines.map((l, i) => (idx.includes(i) ? `${l} CHANGED` : l)).join("\n");
	const base = lines.join("\n");
	const adjacent = probe(base, change(1, 2));
	const oneBlankBetween = probe("a\n\nb\n\nc\n", "a CHANGED\n\nb CHANGED\n\nc\n");
	const oneLineBetween = probe(base, change(1, 3));
	check("changes on adjacent lines are ONE chunk", adjacent === 1, adjacent);
	check("changes in two paragraphs separated by one blank line are also ONE chunk", oneBlankBetween === 1, oneBlankBetween);
	check("changes separated by one unchanged text line are separate chunks", oneLineBetween === 2, oneLineBetween);

	// Accept chunk 1 by pressing its button.
	press(buttons("accept")[0]);
	await tick();
	check("Accept button: chunk is decided, document keeps the proposed text", api.pendingChunks() === 2 && api.getDoc() === PROPOSED, api.pendingChunks());
	check("after Accept the baseline moved, not the document", api.getOriginal().includes("read, search, and write tools for exactly one vault"));

	// Reject the next chunk (the deleted sentence) by pressing its button.
	press(buttons("reject")[0]);
	await tick();
	check(
		"Reject button: original text is back in the document",
		api.pendingChunks() === 1 && api.getDoc().includes("This sentence will be deleted by the proposal."),
		api.pendingChunks(),
	);

	// Edit the proposed text inside the remaining chunk, through the browser's input path.
	const doc = api.getDoc();
	const at = doc.indexOf("reviewed in the same page") + "reviewed in the same page".length;
	api.view.focus();
	api.view.dispatch({ selection: { anchor: at } });
	const typed = document.execCommand("insertText", false, " (edited by the reviewer)");
	await tick();
	check(
		"document is editable through real input (execCommand insertText)",
		typed && api.getDoc().includes("reviewed in the same page (edited by the reviewer)."),
		`execCommand=${typed} contentEditable=${api.view.contentDOM.isContentEditable}`,
	);
	check("editing inside a chunk keeps it one chunk", api.pendingChunks() === 1, api.pendingChunks());

	// Edit an unchanged region: it becomes a new chunk against the on-disk text.
	const at2 = api.getDoc().indexOf("Nothing else to say here.");
	api.view.dispatch({ changes: { from: at2, insert: "Reviewer's own addition. " } });
	await tick();
	check("an edit in unchanged text shows up as its own chunk", api.pendingChunks() === 2, api.pendingChunks());

	const expectedFinal = PROPOSED
		.replace("applied after review.\n", "applied after review.\nThis sentence will be deleted by the proposal.\n")
		.replace("reviewed in the same page.", "reviewed in the same page (edited by the reviewer).")
		.replace("Nothing else to say here.", "Reviewer's own addition. Nothing else to say here.");
	check("final content = accepted + rejected + reviewer edits", api.getDoc() === expectedFinal);

	// Programmatic accept/reject (what "accept all" / keyboard shortcuts would call).
	const pos = api.chunkPositions();
	check("programmatic acceptChunk works", api.accept(pos[0]) === true && api.pendingChunks() === 1);

	// Reject the whole note.
	const second = reviews[2];
	second.section.querySelector("button").click();
	await tick();
	check("Reject note on a new note empties the document", second.api.getDoc() === "" && second.api.pendingChunks() === 0);

	// Conflict markers block Confirm until they are edited out.
	const conflicted = reviews[1];
	check("conflict markers detected, Confirm disabled", conflicted.api.hasConflictMarkers() && confirmBtn.disabled);
	const resolved = conflicted.api.getDoc().replace(/<<<<<<< disk\n[\s\S]*?=======\n([\s\S]*?)>>>>>>> proposed\n/, "$1");
	conflicted.api.view.dispatch({ changes: { from: 0, to: conflicted.api.view.state.doc.length, insert: resolved } });
	await tick();
	await tick();
	check("after resolving the markers, Confirm is enabled", !conflicted.api.hasConflictMarkers() && !confirmBtn.disabled);

	// A large note: 4,000 lines, 60 scattered changes.
	const bigOrig = Array.from({ length: 4000 }, (_, i) => `Line ${i} of a long note with some words in it.`).join("\n") + "\n";
	const bigProp = bigOrig.split("\n").map((l, i) => (i % 67 === 5 ? `${l} CHANGED` : l)).join("\n");
	const bigHost = document.createElement("div");
	container.append(bigHost);
	const t0 = performance.now();
	const big = NotorReview.createNoteReview(bigHost, { original: bigOrig, proposed: bigProp, nonce });
	const ms = Math.round(performance.now() - t0);
	check(`${Math.round(bigOrig.length / 1024)} KB note with 60 scattered changes: 60 chunks, opens quickly`, big.pendingChunks() === 60 && ms < 1500, `${ms} ms, chunks=${big.pendingChunks()}`);
	big.destroy();
	const t1 = performance.now();
	const bigDefault = NotorReview.createNoteReview(bigHost, { original: bigOrig, proposed: bigProp, nonce, diffConfig: { scanLimit: 500 } });
	check(
		"same note with the package's default diffConfig collapses into ONE chunk",
		bigDefault.pendingChunks() === 1,
		`${Math.round(performance.now() - t1)} ms, chunks=${bigDefault.pendingChunks()}`,
	);
	bigDefault.destroy();
	bigHost.remove();

	await tick();
	check("no Content-Security-Policy violations", cspViolations.length === 0, cspViolations.join(" | "));
	check("editor styles are applied (CSP did not block them)", getComputedStyle(host.querySelector(".cm-editor")).display === "flex");

	return checks;
}

if (new URLSearchParams(location.search).has("selftest")) {
	selftest()
		.catch((e) => [{ name: "selftest threw", pass: false, detail: String(e && e.stack || e) }])
		.then((checks) => {
			document.getElementById("result").textContent = JSON.stringify(checks, null, 2);
			return fetch("result", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(checks) });
		});
}
