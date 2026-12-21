import { describe, expect, it } from "vitest";
import {
	classifyResult, parseBacklinks, parseFiles, parseFolders, parseProperties, parseSearch, parseVaultInfo,
} from "./cli-parse.js";
import type { CliResult } from "./cli-runner.js";
import { BackendError, type BackendErrorKind } from "./types.js";

/** An answer on stdout with exit code 0, which is how the CLI reports almost everything. */
const out = (stdout: string, extra: Partial<CliResult> = {}): CliResult => ({
	stdout, stderr: "", code: 0, killed: "no", ...extra,
});

const kindOf = (fn: () => unknown): BackendErrorKind | "no error" => {
	try {
		fn();
	} catch (e) {
		if (e instanceof BackendError) return e.kind;
		throw e;
	}
	return "no error";
};

const classify = (result: CliResult, alwaysPrints = true) =>
	classifyResult(result, { command: "files", vault: "my-vault", alwaysPrints });

describe("classifyResult: answers any command can get", () => {
	it("returns stdout when the call got through", () => {
		expect(classify(out("ai/Note.md\n"))).toBe("ai/Note.md\n");
	});

	it("recognises 'Obsidian is not running': stderr and exit code 1, the one failure that is not in-band", () => {
		const result: CliResult = {
			stdout: "",
			stderr: "The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again.\n",
			code: 1,
			killed: "no",
		};
		expect(kindOf(() => classify(result))).toBe("obsidian-not-running");
	});

	it("reports another non-zero exit with nothing on stdout as unexpected, with the stderr line", () => {
		const result: CliResult = { stdout: "", stderr: "dyld: something broke\n", code: 134, killed: "no" };
		expect(() => classify(result)).toThrow(/exit code 134: dyld: something broke/);
		expect(kindOf(() => classify(result))).toBe("unexpected-output");
	});

	it("recognises 'CLI not enabled', which is in-band and can answer any command", () => {
		const sentence = "Command line interface is not enabled. Please turn it on in Settings > General > Advanced.\n";
		expect(kindOf(() => classify(out(sentence)))).toBe("cli-not-enabled");
		expect(kindOf(() => classifyResult(out(sentence), { command: "search:context", vault: "v", alwaysPrints: true }))).toBe("cli-not-enabled");
	});

	it("recognises an unknown vault", () => {
		expect(kindOf(() => classify(out("Vault not found.\n")))).toBe("vault-unknown");
		expect(() => classify(out("Vault not found.\n"))).toThrow(/"my-vault"/);
	});

	it("reads 'Command … not found' as a vault that is still loading", () => {
		expect(kindOf(() => classify(out('Error: Command "files" not found. Did you mean: file?\n')))).toBe("vault-loading");
		expect(kindOf(() => classify(out('Error: Command "vault" not found. Did you mean: daily?\n')))).toBe("vault-loading");
		expect(kindOf(() => classify(out('Error: Command "eval" not found. It may require a plugin to be enabled.\n')))).toBe("vault-loading");
	});

	it("treats empty output from a command that always prints as a failure", () => {
		expect(kindOf(() => classify(out(""), true))).toBe("empty-answer");
		expect(kindOf(() => classify(out("\n"), true))).toBe("empty-answer");
	});

	it("accepts empty output from a command that can print nothing", () => {
		expect(classify(out(""), false)).toBe("");
	});

	it("reports no output at the time limit as a timeout, whatever the command", () => {
		const killed = out("", { code: null, killed: "timeout" });
		expect(kindOf(() => classify(killed, true))).toBe("timeout");
		expect(kindOf(() => classify(killed, false))).toBe("timeout");
	});

	it("keeps the complete output of a client that hung after printing and was killed", () => {
		expect(classify(out("ai/Note.md\n", { code: null, killed: "settled" }))).toBe("ai/Note.md\n");
	});

	it("does not mistake a listing for one of the sentences", () => {
		const listing = "Command line interface is not enabled.md\nVault not found.\nai/Note.md\n";
		expect(classify(out(listing))).toBe(listing);
	});
});

describe("parseVaultInfo", () => {
	it("returns the one line", () => {
		expect(parseVaultInfo("my-vault\n")).toBe("my-vault");
		expect(parseVaultInfo("/some/where/my-vault\n")).toBe("/some/where/my-vault");
	});

	it("rejects an error line and more than one line", () => {
		expect(kindOf(() => parseVaultInfo("Error: something went wrong\n"))).toBe("cli-error");
		expect(kindOf(() => parseVaultInfo("name\tmy-vault\npath\t/x\n"))).toBe("unexpected-output");
	});
});

describe("parseFiles", () => {
	it("splits the listing into paths", () => {
		expect(parseFiles("ai/A.md\nai/sub/B.md\nimg/pic.png\n", { killed: "no" })).toEqual([
			"ai/A.md", "ai/sub/B.md", "img/pic.png",
		]);
	});

	it("takes no output as no files: an empty folder and a missing one both print nothing", () => {
		expect(parseFiles("", { killed: "no" })).toEqual([]);
	});

	it("rejects a listing that was cut short", () => {
		expect(kindOf(() => parseFiles("ai/A.md\nai/su", { killed: "timeout" }))).toBe("timeout");
		expect(kindOf(() => parseFiles("ai/A.md\nai/su", { killed: "settled" }))).toBe("timeout");
		expect(kindOf(() => parseFiles("ai/A.md\n", { killed: "timeout" }))).toBe("timeout");
	});

	it("accepts a complete listing from a client that hung afterwards", () => {
		expect(parseFiles("ai/A.md\n", { killed: "settled" })).toEqual(["ai/A.md"]);
	});

	it("reports an error line", () => {
		expect(kindOf(() => parseFiles("Error: something went wrong\n", { killed: "no" }))).toBe("cli-error");
	});

	it("keeps a file whose name starts with 'Error: ' when it is not the only line", () => {
		expect(parseFiles("ai/A.md\nError: odd name.md\n", { killed: "no" })).toEqual(["ai/A.md", "Error: odd name.md"]);
	});
});

describe("parseFolders", () => {
	it("leaves out the folder itself", () => {
		expect(parseFolders("ai\nai/sub\nai/sub/deep\n", { killed: "no" }, "ai")).toEqual(["ai/sub", "ai/sub/deep"]);
		expect(parseFolders("ai/sub\n", { killed: "no" }, "ai/sub")).toEqual([]);
	});

	it("leaves out the root entry", () => {
		expect(parseFolders("/\nai\nai/sub\n", { killed: "no" }, "")).toEqual(["ai", "ai/sub"]);
	});

	it("returns null for a folder that does not exist", () => {
		expect(parseFolders('Error: Folder "ai/nope" not found.\n', { killed: "no" }, "ai/nope")).toBeNull();
	});

	it("reports any other error", () => {
		expect(kindOf(() => parseFolders("Error: something went wrong\n", { killed: "no" }, "ai"))).toBe("cli-error");
	});
});

describe("parseSearch", () => {
	const json = JSON.stringify([
		{ file: "ai/A.md", matches: [{ line: 3, text: "a needle here" }, { line: 3, text: "a needle here" }] },
		{ file: "ai/B.md", matches: [{ line: 1, text: "needle" }] },
	]);

	it("parses the hits", () => {
		const hits = parseSearch(`${json}\n`, { killed: "no" });
		expect(hits).toHaveLength(2);
		expect(hits[0]).toEqual({
			file: "ai/A.md",
			matches: [{ line: 3, text: "a needle here" }, { line: 3, text: "a needle here" }],
		});
	});

	it("reads the sentence for no hits, which is not JSON even with format=json", () => {
		expect(parseSearch("No matches found.\n", { killed: "no" })).toEqual([]);
	});

	it("reports a bad pattern as an invalid query, with the reason", () => {
		const stdout = "Error: Failed to parse regular expression. Invalid regular expression: /fo(/: Unterminated group\n";
		expect(kindOf(() => parseSearch(stdout, { killed: "no" }))).toBe("invalid-query");
		expect(() => parseSearch(stdout, { killed: "no" })).toThrow(/Unterminated group/);
	});

	it("reports another error line", () => {
		expect(kindOf(() => parseSearch("Error: Missing required parameter: query\n", { killed: "no" }))).toBe("cli-error");
	});

	it("rejects JSON that was cut short, and does not pass the text on", () => {
		const cut = json.slice(0, 40);
		expect(kindOf(() => parseSearch(cut, { killed: "timeout" }))).toBe("timeout");
		expect(kindOf(() => parseSearch(cut, { killed: "no" }))).toBe("unexpected-output");
		try {
			parseSearch(cut, { killed: "no" });
		} catch (e) {
			expect((e as Error).message).not.toContain("needle");
			expect((e as Error).message).not.toContain("ai/A.md");
		}
	});

	it("rejects JSON of another shape", () => {
		expect(kindOf(() => parseSearch('{"file":"x"}', { killed: "no" }))).toBe("unexpected-output");
		expect(kindOf(() => parseSearch('[{"file":"x","matches":[{"line":"1","text":"t"}]}]', { killed: "no" }))).toBe("unexpected-output");
		expect(kindOf(() => parseSearch('[{"file":1,"matches":[]}]', { killed: "no" }))).toBe("unexpected-output");
	});
});

describe("parseBacklinks", () => {
	it("parses the list of linking files", () => {
		const stdout = '[\n  {\n    "file": "ai/B.md"\n  },\n  {\n    "file": "notes/C.md"\n  }\n]\n';
		expect(parseBacklinks(stdout, { killed: "no" })).toEqual(["ai/B.md", "notes/C.md"]);
	});

	it("reads the sentence for none", () => {
		expect(parseBacklinks("No backlinks found.\n", { killed: "no" })).toEqual([]);
	});

	it("reports a missing note as not found", () => {
		expect(kindOf(() => parseBacklinks('Error: File "ai/Nope.md" not found.\n', { killed: "no" }))).toBe("not-found");
	});

	it("rejects anything else", () => {
		expect(kindOf(() => parseBacklinks("[{}]", { killed: "no" }))).toBe("unexpected-output");
		expect(kindOf(() => parseBacklinks("file\nai/B.md\n", { killed: "no" }))).toBe("unexpected-output");
	});
});

describe("parseProperties", () => {
	it("parses the frontmatter object", () => {
		const stdout = '{\n  "title": "Alpha",\n  "tags": [\n    "one"\n  ],\n  "empty": null\n}\n';
		expect(parseProperties(stdout, { killed: "no" })).toEqual({ title: "Alpha", tags: ["one"], empty: null });
	});

	it("reads the sentence for a note without frontmatter as null", () => {
		expect(parseProperties("No frontmatter found.\n", { killed: "no" })).toBeNull();
	});

	it("reports a missing note as not found", () => {
		expect(kindOf(() => parseProperties('Error: File "ai/Nope.md" not found.\n', { killed: "no" }))).toBe("not-found");
	});

	it("rejects a list", () => {
		expect(kindOf(() => parseProperties("[]", { killed: "no" }))).toBe("unexpected-output");
	});
});
