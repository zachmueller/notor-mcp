import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { splitFrontmatter, SpliceError, yamlSplice, type FrontmatterOp } from "./yaml-splice.js";

// Shapes copied from spikes/05-frontmatter-formatting/fixtures.mjs (synthetic, no real
// notes). The one property that matters: every line outside the keys named in the
// operation comes through byte for byte, and the result parses to the expected data.

const body = "\n# Title\n\nBody text.\n";
const FIXTURES: Record<string, string> = {
	"obsidian-plain": `---\nstatus: design\ncreated: 2026-01-15\ntags:\n  - project\n  - ai\n---${body}`,
	"obsidian-wikilink-list": `---\nrelated:\n  - "[[Some Note]]"\n  - "[[Folder/Other Note|alias]]"\nparent: "[[Index]]"\n---${body}`,
	"obsidian-types": `---\ncount: 3\nratio: 0.25\ndone: false\ndue: 2026-02-01\nupdated: 2026-02-01T09:30:00\nempty:\n---${body}`,
	"single-quoted": `---\ntitle: 'It''s a title'\nlink: '[[Some Note]]'\n---${body}`,
	"double-quoted-plain": `---\ntitle: "Plain words"\nstatus: "draft"\n---${body}`,
	"flow-list": `---\ntags: [project, ai, notes]\naliases: []\n---${body}`,
	"flow-map": `---\nmeta: {owner: me, rank: 2}\n---${body}`,
	"unindented-list": `---\ntags:\n- project\n- ai\n---${body}`,
	"four-space-list": `---\ntags:\n    - project\n    - ai\n---${body}`,
	comments: `---\n# top comment\nstatus: design # trailing comment\n# between keys\ncreated: 2026-01-15\n---${body}`,
	"blank-lines": `---\nstatus: design\n\ncreated: 2026-01-15\n\n---${body}`,
	"nested-map": `---\nsource:\n  repo: example/repo\n  paths:\n    - docs/a.md\n    - docs/b.md\n---${body}`,
	"multiline-literal": `---\nsummary: |\n  First line.\n  Second line.\nstatus: design\n---${body}`,
	"multiline-folded": `---\nsummary: >-\n  Folded text that\n  continues here.\n---${body}`,
	"needs-quotes": `---\ntime: "12:30"\nversion: "1.10"\nyes_string: "yes"\nhash: "#not-a-comment"\n---${body}`,
	"ambiguous-plain": `---\nversion: 1.10\noctal: 0123\nyesno: yes\ntilde: ~\n---${body}`,
	unicode: `---\ntitle: Café — naïve 😀\ntags:\n  - 日本語\n---${body}`,
	"trailing-spaces": `---\nstatus: design   \ncreated: 2026-01-15\t\n---${body}`,
	"empty-block": `---\n---${body}`,
	"no-frontmatter": "# Title\n\nBody text.\n",
	"frontmatter-only-no-trailing-newline": "---\nstatus: design\n---",
	crlf: "---\r\nstatus: design\r\ntags:\r\n  - project\r\n---\r\n\r\n# Title\r\n",
	"body-contains-rule": `---\nstatus: design\n---\n\nText\n\n---\n\nMore text\n`,
};

const data = (text: string) => {
	const fm = splitFrontmatter(text);
	return fm ? (parse(text.slice(fm.yamlStart, fm.yamlEnd).replace(/\r\n/g, "\n")) ?? {}) : {};
};
const op = (set: Record<string, unknown> = {}, remove: string[] = []): FrontmatterOp => ({ set, remove });

describe("yamlSplice", () => {
	it.each(Object.entries(FIXTURES))("adds a key to %s and leaves every other byte alone", (_name, text) => {
		const out = yamlSplice(text, op({ reviewed: true }));
		expect(data(out)).toEqual({ ...data(text), reviewed: true });
		const eol = text.includes("\r\n") ? "\r\n" : "\n";
		const fm = splitFrontmatter(text);
		if (fm) {
			// Before the new line: the old block, unchanged. After it: the rest, unchanged.
			const added = `reviewed: true${eol}`;
			const yaml = text.slice(fm.yamlStart, fm.yamlEnd);
			const joined = yaml === "" || yaml.endsWith("\n") ? yaml + added : `${yaml}\n${added}`;
			expect(out).toBe(text.slice(0, fm.yamlStart) + joined + text.slice(fm.yamlEnd));
		} else {
			expect(out).toBe(`---${eol}reviewed: true${eol}---${eol}${text}`);
		}
	});

	it("replaces only the lines of the key it sets", () => {
		const text = FIXTURES["comments"] as string;
		expect(yamlSplice(text, op({ created: "2026-02-02" }))).toBe(
			`---\n# top comment\nstatus: design # trailing comment\n# between keys\ncreated: 2026-02-02\n---${body}`,
		);
	});

	it("replaces a multi-line value whole, in block style", () => {
		expect(yamlSplice(FIXTURES["obsidian-plain"] as string, op({ tags: ["a", "b"] }))).toBe(
			`---\nstatus: design\ncreated: 2026-01-15\ntags:\n  - a\n  - b\n---${body}`,
		);
		expect(yamlSplice(FIXTURES["flow-list"] as string, op({ tags: ["x"] }))).toBe(`---\ntags:\n  - x\naliases: []\n---${body}`);
		expect(yamlSplice(FIXTURES["multiline-literal"] as string, op({ summary: "One line." }))).toBe(
			`---\nsummary: One line.\nstatus: design\n---${body}`,
		);
	});

	it("removes a key with all its lines", () => {
		expect(yamlSplice(FIXTURES["obsidian-plain"] as string, op({}, ["tags"]))).toBe(`---\nstatus: design\ncreated: 2026-01-15\n---${body}`);
		expect(yamlSplice(FIXTURES["nested-map"] as string, op({}, ["source"]))).toBe(`---\n---${body}`);
	});

	// `yes` stays plain: YAML 1.2 reads it as a string, and Obsidian's own
	// processFrontMatter writes it the same way (spike 05).
	it("quotes values the way Obsidian does: wikilinks in double quotes, strings that look like numbers", () => {
		const out = yamlSplice(FIXTURES["no-frontmatter"] as string, op({ parent: "[[Index]]", version: "1.10", flag: "yes", n: 3 }));
		expect(out).toBe(`---\nparent: "[[Index]]"\nversion: "1.10"\nflag: yes\nn: 3\n---\n# Title\n\nBody text.\n`);
		expect(data(out)).toEqual({ parent: "[[Index]]", version: "1.10", flag: "yes", n: 3 });
	});

	it("keeps CRLF line endings in the lines it writes", () => {
		expect(yamlSplice(FIXTURES["crlf"] as string, op({ status: "done", tags: ["a"] }))).toBe(
			"---\r\nstatus: done\r\ntags:\r\n  - a\r\n---\r\n\r\n# Title\r\n",
		);
	});

	it("returns the text unchanged for a no-op and for removing a key that is not there", () => {
		const text = FIXTURES["ambiguous-plain"] as string;
		expect(yamlSplice(text, op())).toBe(text);
		expect(yamlSplice(text, op({}, ["missing"]))).toBe(text);
		expect(yamlSplice(FIXTURES["no-frontmatter"] as string, op({}, ["missing"]))).toBe(FIXTURES["no-frontmatter"]);
	});

	it("accepts a fence with trailing spaces, as read_note does", () => {
		expect(yamlSplice("--- \na: 1\n---\t\nbody\n", op({ b: 2 }))).toBe("--- \na: 1\nb: 2\n---\t\nbody\n");
	});

	it("refuses frontmatter that is not valid YAML, or not a map", () => {
		expect(() => yamlSplice("---\na: [1, 2\n---\n", op({ b: 1 }))).toThrow(SpliceError);
		expect(() => yamlSplice("---\na: 1\na: 2\n---\n", op({ b: 1 }))).toThrow(/not valid YAML/);
		expect(() => yamlSplice("---\n- a\n- b\n---\n", op({ b: 1 }))).toThrow(/not a list of properties/);
	});

	it("refuses to change or remove a key whose anchor another key uses", () => {
		const text = `---\nbase: &b\n  a: 1\nother: *b\n---${body}`;
		expect(() => yamlSplice(text, op({}, ["base"]))).toThrow(/anchor &b/);
		expect(() => yamlSplice(text, op({ base: 2 }))).toThrow(/anchor &b/);
		// The alias itself, and unrelated keys, can change.
		expect(yamlSplice(text, op({}, ["other"]))).toBe(`---\nbase: &b\n  a: 1\n---${body}`);
		expect(yamlSplice(text, op({ x: 1 }))).toBe(`---\nbase: &b\n  a: 1\nother: *b\nx: 1\n---${body}`);
		// An anchor nobody uses is no reason to refuse.
		expect(yamlSplice("---\nk: &unused 1\n---\n", op({ k: 2 }))).toBe("---\nk: 2\n---\n");
	});

	it("refuses a note that starts with a byte-order mark", () => {
		expect(() => yamlSplice("\uFEFF---\na: 1\n---\n", op({ b: 1 }))).toThrow(/byte-order mark/);
	});

	it("does not mistake a horizontal rule in the body for frontmatter", () => {
		expect(splitFrontmatter("# Title\n\n---\n\ntext\n---\n")).toBeNull();
		expect(splitFrontmatter("---\nnever closed\n")).toBeNull();
	});
});
