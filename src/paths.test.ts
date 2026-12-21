import { describe, expect, it } from "vitest";
import { canonicalise, fold, matchPrefix, parentOf, parsePrefix } from "./paths.js";

const note = (input: string) => canonicalise(input, "note");
const folder = (input: string) => canonicalise(input, "folder");

describe("canonicalise (note)", () => {
	it("appends .md unless the path already ends in it", () => {
		expect(note("ai/Plan")).toMatchObject({ ok: true, path: "ai/Plan.md", bare: "ai/Plan" });
		expect(note("ai/Plan.md")).toMatchObject({ ok: true, path: "ai/Plan.md", bare: "ai/Plan.md" });
		expect(note("ai/Plan.MD")).toMatchObject({ ok: true, path: "ai/Plan.MD" });
	});

	it("treats a dot inside a name as part of the name", () => {
		expect(note("ai/Plan v1.2")).toMatchObject({ ok: true, path: "ai/Plan v1.2.md", bare: "ai/Plan v1.2" });
		expect(note("img/pic.png")).toMatchObject({ ok: true, path: "img/pic.png.md", bare: "img/pic.png" });
	});

	it("normalises to NFC", () => {
		const nfd = "ai/cafe\u0301";
		const result = note(nfd);
		expect(result).toMatchObject({ ok: true, path: "ai/caf\u00e9.md" });
		expect(note("ai/caf\u00e9")).toEqual(result);
	});

	it("turns backslashes into slashes and drops empty and '.' segments", () => {
		expect(note("ai\\sub\\Note")).toMatchObject({ ok: true, path: "ai/sub/Note.md" });
		expect(note("ai//sub/./Note.md")).toMatchObject({ ok: true, path: "ai/sub/Note.md" });
		expect(note("./ai/Note")).toMatchObject({ ok: true, path: "ai/Note.md" });
		expect(note("  ai/Note  ")).toMatchObject({ ok: true, path: "ai/Note.md" });
	});

	it.each([
		["/Users/someone/vault/ai/Note.md"],
		["/ai/Note.md"],
		["~/vault/ai/Note.md"],
		["~"],
		["C:\\vault\\Note.md"],
		["c:/vault/Note.md"],
	])("refuses the absolute path %s", (input) => {
		expect(note(input)).toMatchObject({ ok: false, reason: "absolute" });
	});

	it("does not mistake a name that starts with ~ for a home path", () => {
		expect(note("~draft")).toMatchObject({ ok: true, path: "~draft.md" });
	});

	it.each([["../outside"], ["ai/../../outside.md"], ["ai/sub/.."], ["ai\\..\\x"]])(
		"refuses '..' in %s instead of collapsing it",
		(input) => {
			expect(note(input)).toMatchObject({ ok: false, reason: "parent-segment" });
		},
	);

	it.each([[".obsidian/app.json"], ["ai/.clinerules"], ["ai/.hidden/Note.md"], [".trash/Note"], ["ai/...x"]])(
		"refuses the dot-prefixed segment in %s",
		(input) => {
			expect(note(input)).toMatchObject({ ok: false, reason: "dot-segment" });
		},
	);

	it.each([[""], ["   "], ["/"], ["./"]])("refuses the empty path %j", (input) => {
		const result = note(input);
		expect(result.ok).toBe(false);
	});

	it("refuses control characters", () => {
		expect(note("ai/No\nte")).toMatchObject({ ok: false, reason: "invalid-characters" });
		expect(note("ai/No\u0000te")).toMatchObject({ ok: false, reason: "invalid-characters" });
	});
});

describe("canonicalise (folder)", () => {
	it("keeps the path as a folder and takes the empty path as the vault root", () => {
		expect(folder("ai/")).toMatchObject({ ok: true, path: "ai" });
		expect(folder("ai/sub")).toMatchObject({ ok: true, path: "ai/sub" });
		expect(folder("")).toMatchObject({ ok: true, path: "" });
		expect(folder("v1.2")).toMatchObject({ ok: true, path: "v1.2" });
	});

	it("applies the same refusals", () => {
		expect(folder("/ai")).toMatchObject({ ok: false, reason: "absolute" });
		expect(folder("ai/..")).toMatchObject({ ok: false, reason: "parent-segment" });
		expect(folder(".obsidian")).toMatchObject({ ok: false, reason: "dot-segment" });
	});
});

describe("matchPrefix", () => {
	const prefixes = [parsePrefix("ai/"), parsePrefix("shared/notor")];

	it("matches whole path segments", () => {
		expect(matchPrefix("ai/Note.md", prefixes)?.display).toBe("ai/");
		expect(matchPrefix("ai/deep/er/Note.md", prefixes)?.display).toBe("ai/");
		expect(matchPrefix("ai", prefixes)?.display).toBe("ai/");
		expect(matchPrefix("shared/notor/docs/x.md", prefixes)?.display).toBe("shared/notor/");
	});

	it("does not match a folder whose name only starts the same way", () => {
		expect(matchPrefix("ai-old/Note.md", prefixes)).toBeNull();
		expect(matchPrefix("aid/Note.md", prefixes)).toBeNull();
		expect(matchPrefix("ai.md", prefixes)).toBeNull();
		expect(matchPrefix("shared/notor-mcp/x.md", prefixes)).toBeNull();
		expect(matchPrefix("shared/x.md", prefixes)).toBeNull();
		expect(matchPrefix("notes/ai/Note.md", prefixes)).toBeNull();
	});

	it("ignores case", () => {
		expect(matchPrefix("AI/Note.md", prefixes)?.display).toBe("ai/");
		expect(matchPrefix("Shared/NOTOR/x.md", prefixes)?.display).toBe("shared/notor/");
		expect(matchPrefix("ai/x.md", [parsePrefix("AI/")])?.display).toBe("AI/");
	});

	it("ignores the Unicode form", () => {
		const nfc = [parsePrefix("caf\u00e9/")];
		expect(matchPrefix("cafe\u0301/x.md", nfc)).not.toBeNull();
		expect(matchPrefix("caf\u00e9/x.md", [parsePrefix("cafe\u0301/")])).not.toBeNull();
	});

	it("matches nothing when there are no prefixes", () => {
		expect(matchPrefix("ai/x.md", [])).toBeNull();
	});
});

describe("parsePrefix", () => {
	it("accepts a folder with or without slashes around it", () => {
		expect(parsePrefix("ai").display).toBe("ai/");
		expect(parsePrefix("ai/").display).toBe("ai/");
		expect(parsePrefix("ai/project/").segments).toEqual(["ai", "project"]);
	});

	it("refuses the vault root, an absolute path and '..'", () => {
		expect(() => parsePrefix("")).toThrow(/vault root/);
		expect(() => parsePrefix("./")).toThrow(/vault root/);
		expect(() => parsePrefix("/Users/someone/vault/ai")).toThrow(/absolute/);
		expect(() => parsePrefix("ai/../x")).toThrow(/"\.\."/);
	});

	it("accepts a dot-prefixed folder, which is harmless in a list", () => {
		expect(parsePrefix(".trash/").display).toBe(".trash/");
	});
});

describe("helpers", () => {
	it("fold makes case and Unicode form irrelevant", () => {
		expect(fold("AI/Cafe\u0301")).toBe(fold("ai/caf\u00e9"));
	});

	it("parentOf", () => {
		expect(parentOf("ai/sub/Note.md")).toBe("ai/sub");
		expect(parentOf("Note.md")).toBe("");
	});
});
