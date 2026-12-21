import { describe, expect, it } from "vitest";
import { FakeVaultBackend, type FakeVaultOptions } from "./backend/fake.js";
import { BackendError } from "./backend/types.js";
import { PathGate } from "./gate.js";
import { parsePrefix } from "./paths.js";

const FILES: Record<string, string> = {
	"ai/Plan.md": "plan\n",
	"ai/project/Design v1.2.md": "design\n",
	"ai/caf\u00e9.md": "coffee\n",
	"ai-old/Plan.md": "old plan\n",
	"notes/Journal.md": "journal\n",
	"notes/Unique Name.md": "unique\n",
	"notes/img/pic.png": "png",
	"shared/notor/docs/vault-tools.md": "tools\n",
	"shared/carp/Readme.md": "carp\n",
	"linked/Outside.md": "outside\n",
	"ai/alias/Elsewhere.md": "in vault\n",
	"notes/to-ai/Target.md": "approved target\n",
	"ai/to-shared/Hidden.md": "hidden\n",
};

const SYMLINKS: Record<string, string> = {
	// A folder in a code repo, linked in and listed in excludePaths.
	"shared/notor": "/repos/notor",
	// A folder linked in from outside and not listed anywhere.
	linked: "/elsewhere/linked",
	// Links that stay inside the vault.
	"ai/alias": "/vault/notes/real",
	"notes/to-ai": "/vault/ai/real",
	"ai/to-shared": "/vault/shared/carp",
};

function setup(options: Partial<FakeVaultOptions> & { approve?: string[]; exclude?: string[] } = {}) {
	const backend = new FakeVaultBackend({ root: "/vault", files: FILES, symlinks: SYMLINKS, ...options });
	const gate = new PathGate(
		{
			autoApprovePaths: (options.approve ?? ["ai/"]).map(parsePrefix),
			excludePaths: (options.exclude ?? ["shared/"]).map(parsePrefix),
		},
		backend,
	);
	return { backend, gate };
}

describe("PathGate.checkNote: decisions", () => {
	it("approves a note under an approved path", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("ai/Plan.md")).toEqual({ decision: "approved", path: "ai/Plan.md", exists: true });
	});

	it("gates a note anywhere else", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("notes/Journal.md")).toEqual({
			decision: "gated", path: "notes/Journal.md", exists: true,
		});
	});

	it("excludes a note under an excluded path and gives its real location", async () => {
		const { gate } = setup();
		const d = await gate.checkNote("shared/notor/docs/vault-tools.md");
		expect(d).toMatchObject({
			decision: "excluded",
			path: "shared/notor/docs/vault-tools.md",
			prefix: "shared/",
			realPath: "/repos/notor/docs/vault-tools.md",
		});
		expect(d.decision === "excluded" && d.message).toContain("/repos/notor/docs/vault-tools.md");
	});

	it("excludes a real folder under an excluded path too", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("shared/carp/Readme")).toMatchObject({
			decision: "excluded", realPath: "/vault/shared/carp/Readme.md",
		});
	});

	it("lets an exclusion win over an approval of the same folder", async () => {
		const { gate } = setup({ approve: ["ai/", "shared/"], exclude: ["shared/"] });
		expect(await gate.checkNote("shared/carp/Readme.md")).toMatchObject({ decision: "excluded" });
	});

	it("lets an exclusion inside an approved folder win", async () => {
		const { gate } = setup({ approve: ["ai/"], exclude: ["ai/project/"] });
		expect(await gate.checkNote("ai/project/Design v1.2")).toMatchObject({ decision: "excluded", prefix: "ai/project/" });
		expect(await gate.checkNote("ai/Plan")).toMatchObject({ decision: "approved" });
	});

	it("lets an exclusion of a parent win over an approval inside it", async () => {
		const { gate } = setup({ approve: ["shared/carp/"], exclude: ["shared/"] });
		expect(await gate.checkNote("shared/carp/Readme.md")).toMatchObject({ decision: "excluded" });
	});

	it("still excludes when the real location cannot be found out", async () => {
		const { gate, backend } = setup();
		backend.realpath = async () => {
			throw new Error("EACCES");
		};
		expect(await gate.checkNote("shared/carp/Readme.md")).toMatchObject({ decision: "excluded", realPath: null });
	});
});

describe("PathGate.checkNote: canonicalisation", () => {
	it("appends .md", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("ai/Plan")).toMatchObject({ decision: "approved", path: "ai/Plan.md" });
		expect(await gate.checkNote("ai/project/Design v1.2")).toMatchObject({
			decision: "approved", path: "ai/project/Design v1.2.md",
		});
	});

	it("refuses an existing file that is not Markdown", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("notes/img/pic.png")).toMatchObject({ decision: "refused", reason: "not-markdown" });
		// Also when it is found by name.
		expect(await gate.checkNote("pic.png")).toMatchObject({ decision: "refused", reason: "not-markdown" });
	});

	it("refuses a file, folder or non-Markdown file under an excluded path as excluded, with its real location", async () => {
		const { gate } = setup({ files: { ...FILES, "shared/carp/run.json": "{}", "shared/carp/dir.md/x.md": "x" } });
		expect(await gate.checkNote("shared/carp/run.json")).toMatchObject({
			decision: "excluded", path: "shared/carp/run.json", realPath: "/vault/shared/carp/run.json",
		});
		expect(await gate.checkNote("run.json")).toMatchObject({ decision: "excluded", path: "shared/carp/run.json" });
		expect(await gate.checkNote("shared/carp/dir.md")).toMatchObject({ decision: "excluded", path: "shared/carp/dir.md" });
		expect(await gate.checkFolder("shared/carp/Readme.md")).toMatchObject({ decision: "excluded", path: "shared/carp/Readme.md" });
		expect(await gate.checkNote("shared/notor/docs/vault-tools.md")).toMatchObject({ realPath: "/repos/notor/docs/vault-tools.md" });
	});

	it("refuses a folder given as a note", async () => {
		const { gate } = setup({ files: { ...FILES, "odd.md/inner.md": "x" } });
		expect(await gate.checkNote("odd.md")).toMatchObject({ decision: "refused", reason: "wrong-kind" });
	});

	it("matches prefixes on path segments: ai/ is not ai-old/", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("ai-old/Plan.md")).toMatchObject({ decision: "gated", path: "ai-old/Plan.md" });
	});

	it("compares case-insensitively and returns the indexed case", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("AI/PLAN.MD")).toEqual({ decision: "approved", path: "ai/Plan.md", exists: true });
		expect(await gate.checkNote("NOTES/journal")).toEqual({ decision: "gated", path: "notes/Journal.md", exists: true });
		expect(await gate.checkNote("SHARED/Carp/README.md")).toMatchObject({
			decision: "excluded", path: "shared/carp/Readme.md",
		});
	});

	it("matches a prefix written in another case in the config", async () => {
		const { gate } = setup({ approve: ["AI/"], exclude: ["Shared"] });
		expect(await gate.checkNote("ai/Plan.md")).toMatchObject({ decision: "approved" });
		expect(await gate.checkNote("shared/carp/Readme.md")).toMatchObject({ decision: "excluded" });
	});

	it("normalises to NFC, so an NFD spelling is the same note", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("ai/cafe\u0301")).toEqual({ decision: "approved", path: "ai/caf\u00e9.md", exists: true });
		expect(await gate.checkNote("AI/CAFE\u0301.md")).toMatchObject({ decision: "approved", path: "ai/caf\u00e9.md" });
	});

	it("refuses an absolute path, and says what the vault path is when it is inside the vault", async () => {
		const { gate } = setup();
		const inside = await gate.checkNote("/vault/ai/Plan.md");
		expect(inside).toMatchObject({ decision: "refused", reason: "absolute" });
		expect(inside.decision === "refused" && inside.message).toContain('"ai/Plan.md"');
		const outside = await gate.checkNote("/etc/passwd");
		expect(outside).toMatchObject({ decision: "refused", reason: "absolute" });
		expect(outside.decision === "refused" && outside.message).not.toContain("inside the vault");
		expect(await gate.checkNote("~/vault/ai/Plan.md")).toMatchObject({ decision: "refused", reason: "absolute" });
	});

	it("refuses '..' without asking the backend", async () => {
		const { gate, backend } = setup();
		expect(await gate.checkNote("ai/../notes/Journal.md")).toMatchObject({ decision: "refused", reason: "parent-segment" });
		expect(await gate.checkNote("../vault/ai/Plan.md")).toMatchObject({ decision: "refused", reason: "parent-segment" });
		expect(backend.calls).toEqual([]);
	});

	it("refuses a dot-prefixed segment, also inside an approved path", async () => {
		const { gate, backend } = setup();
		expect(await gate.checkNote(".obsidian/app.json")).toMatchObject({ decision: "refused", reason: "dot-segment" });
		expect(await gate.checkNote("ai/.clinerules")).toMatchObject({ decision: "refused", reason: "dot-segment" });
		expect(await gate.checkNote("ai/.hidden/Note.md")).toMatchObject({ decision: "refused", reason: "dot-segment" });
		expect(backend.calls).toEqual([]);
	});
});

describe("PathGate.checkNote: name resolution", () => {
	it("resolves a bare name to the note's path, then gates that path", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("Unique Name")).toEqual({
			decision: "gated", path: "notes/Unique Name.md", exists: true,
		});
		expect(await gate.checkNote("Design v1.2")).toEqual({
			decision: "approved", path: "ai/project/Design v1.2.md", exists: true,
		});
	});

	it("applies the exclusion to the resolved path", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("vault-tools")).toMatchObject({
			decision: "excluded", path: "shared/notor/docs/vault-tools.md",
		});
	});

	it("prefers the note at the given path over a note with that name elsewhere", async () => {
		const { gate } = setup({ files: { ...FILES, "Plan.md": "root plan\n" } });
		expect(await gate.checkNote("ai/Plan")).toMatchObject({ path: "ai/Plan.md" });
		expect(await gate.checkNote("ai-old/Plan")).toMatchObject({ path: "ai-old/Plan.md" });
	});

	it("reports a path that is not there as missing, with its folder in the indexed case", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("AI/Project/New note")).toEqual({
			decision: "approved", path: "ai/project/New note.md", exists: false,
		});
		expect(await gate.checkNote("nowhere/New note")).toEqual({
			decision: "gated", path: "nowhere/New note.md", exists: false,
		});
	});

	it("leaves names alone when asked to, as a create will", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("Unique Name", { resolveNames: false })).toEqual({
			decision: "gated", path: "Unique Name.md", exists: false,
		});
	});
});

describe("PathGate.checkNote: symlinks", () => {
	it("refuses a note that is reached through a symlink to outside the vault", async () => {
		const { gate } = setup();
		const d = await gate.checkNote("linked/Outside.md");
		expect(d).toMatchObject({ decision: "refused", reason: "outside-vault" });
		expect(d.decision === "refused" && d.message).toContain("/elsewhere/linked/Outside.md");
		expect(d.decision === "refused" && d.message).toContain("excludePaths");
	});

	it("refuses a new note under such a symlink too", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("linked/New")).toMatchObject({ decision: "refused", reason: "outside-vault" });
	});

	it("excludes, not refuses, when the symlinked folder is listed in excludePaths", async () => {
		const { gate } = setup({ exclude: ["shared/", "linked/"] });
		expect(await gate.checkNote("linked/Outside.md")).toMatchObject({
			decision: "excluded", realPath: "/elsewhere/linked/Outside.md",
		});
	});

	it("is not fooled by a sibling folder whose name starts like the vault's", async () => {
		const { gate } = setup({
			files: { ...FILES, "trick/Note.md": "x" },
			symlinks: { ...SYMLINKS, trick: "/vault-backup/trick" },
		});
		expect(await gate.checkNote("trick/Note.md")).toMatchObject({ decision: "refused", reason: "outside-vault" });
	});

	it("does not approve a link under an approved path that points to an unapproved place", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("ai/alias/Elsewhere.md")).toMatchObject({ decision: "gated" });
	});

	it("does not approve a link outside the approved paths that points into one", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("notes/to-ai/Target.md")).toMatchObject({ decision: "gated" });
	});

	it("excludes a link whose real location is under an excluded path", async () => {
		const { gate } = setup();
		expect(await gate.checkNote("ai/to-shared/Hidden.md")).toMatchObject({
			decision: "excluded", prefix: "shared/", realPath: "/vault/shared/carp/Hidden.md",
		});
	});

	it("compares against the vault's real location when the vault root is itself a symlink", async () => {
		const { gate, backend } = setup();
		const realpath = backend.realpath.bind(backend);
		backend.realpath = async (p) => (await realpath(p)).replace(/^\/vault(?=\/|$)/, "/Volumes/disk/vault");
		expect(await gate.checkNote("ai/Plan.md")).toMatchObject({ decision: "approved" });
		expect(await gate.checkNote("linked/Outside.md")).toMatchObject({ decision: "refused", reason: "outside-vault" });
	});
});

describe("PathGate.checkFolder", () => {
	it("takes the empty path as the vault root", async () => {
		const { gate } = setup();
		expect(await gate.checkFolder("")).toEqual({ decision: "gated", path: "", exists: true });
		expect(await gate.checkFolder("/")).toMatchObject({ decision: "refused", reason: "absolute" });
	});

	it("decides for folders as for notes, in the indexed case", async () => {
		const { gate } = setup();
		expect(await gate.checkFolder("AI/Project/")).toEqual({ decision: "approved", path: "ai/project", exists: true });
		expect(await gate.checkFolder("notes")).toEqual({ decision: "gated", path: "notes", exists: true });
		expect(await gate.checkFolder("shared/carp")).toMatchObject({ decision: "excluded" });
		expect(await gate.checkFolder("SHARED")).toMatchObject({ decision: "excluded", path: "shared" });
		expect(await gate.checkFolder("linked")).toMatchObject({ decision: "refused", reason: "outside-vault" });
		expect(await gate.checkFolder("ai-old")).toMatchObject({ decision: "gated" });
	});

	it("reports a missing folder and refuses a file", async () => {
		const { gate } = setup();
		expect(await gate.checkFolder("ai/nope")).toEqual({ decision: "approved", path: "ai/nope", exists: false });
		expect(await gate.checkFolder("ai/Plan.md")).toMatchObject({ decision: "refused", reason: "wrong-kind" });
		expect(await gate.checkFolder(".obsidian")).toMatchObject({ decision: "refused", reason: "dot-segment" });
	});
});

describe("PathGate.isExcluded", () => {
	it("filters by segment, ignoring case, without asking the backend", () => {
		const { gate, backend } = setup();
		expect(gate.isExcluded("shared/carp/Readme.md")).toBe(true);
		expect(gate.isExcluded("Shared/x.md")).toBe(true);
		expect(gate.isExcluded("shared")).toBe(true);
		expect(gate.isExcluded("shared-notes/x.md")).toBe(false);
		expect(gate.isExcluded("ai/shared/x.md")).toBe(false);
		expect(backend.calls).toEqual([]);
	});
});

describe("PathGate when Obsidian cannot be reached", () => {
	it("lets the backend's error through instead of deciding", async () => {
		const { gate, backend } = setup();
		backend.unavailable = new BackendError("obsidian-not-running", "Obsidian is not running.");
		await expect(gate.checkNote("ai/Plan.md")).rejects.toMatchObject({ kind: "obsidian-not-running" });
		// A lexical refusal needs no backend.
		expect(await gate.checkNote("../x")).toMatchObject({ decision: "refused", reason: "parent-segment" });
	});
});
