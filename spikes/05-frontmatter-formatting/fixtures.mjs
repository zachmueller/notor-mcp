// Synthetic frontmatter shapes for spike 05. Nothing here comes from a real vault.
// Each fixture is a whole note: frontmatter block (or none) plus a short body.

const body = "\n# Title\n\nBody text.\n";

export const fixtures = {
	// What Obsidian's own Properties UI writes.
	"obsidian-plain": `---\nstatus: design\ncreated: 2026-01-15\ntags:\n  - project\n  - ai\n---${body}`,
	"obsidian-wikilink-list": `---\nrelated:\n  - "[[Some Note]]"\n  - "[[Folder/Other Note|alias]]"\nparent: "[[Index]]"\n---${body}`,
	"obsidian-types": `---\ncount: 3\nratio: 0.25\ndone: false\ndue: 2026-02-01\nupdated: 2026-02-01T09:30:00\nempty:\n---${body}`,
	"aliases-and-cssclasses": `---\naliases:\n  - Short Name\n  - "Name: with colon"\ncssclasses:\n  - wide\n---${body}`,

	// Hand-written or tool-written variations.
	"single-quoted": `---\ntitle: 'It''s a title'\nlink: '[[Some Note]]'\n---${body}`,
	"double-quoted-plain": `---\ntitle: "Plain words"\nstatus: "draft"\n---${body}`,
	"flow-list": `---\ntags: [project, ai, notes]\naliases: []\n---${body}`,
	"flow-map": `---\nmeta: {owner: me, rank: 2}\n---${body}`,
	"unindented-list": `---\ntags:\n- project\n- ai\n---${body}`,
	"four-space-list": `---\ntags:\n    - project\n    - ai\n---${body}`,
	"comments": `---\n# top comment\nstatus: design # trailing comment\n# between keys\ncreated: 2026-01-15\n---${body}`,
	"blank-lines": `---\nstatus: design\n\ncreated: 2026-01-15\n\n---${body}`,
	"nested-map": `---\nsource:\n  repo: example/repo\n  paths:\n    - docs/a.md\n    - docs/b.md\n---${body}`,
	"list-of-maps": `---\nsteps:\n  - name: one\n    done: true\n  - name: two\n    done: false\n---${body}`,
	"multiline-literal": `---\nsummary: |\n  First line.\n  Second line.\nstatus: design\n---${body}`,
	"multiline-folded": `---\nsummary: >-\n  Folded text that\n  continues here.\n---${body}`,
	"long-string": `---\ndescription: ${"A long single-line description that goes well past eighty characters. ".repeat(3).trim()}\n---${body}`,
	"needs-quotes": `---\ntime: "12:30"\nversion: "1.10"\nyes_string: "yes"\nnull_string: "null"\nhash: "#not-a-comment"\ncolon: "a: b"\n---${body}`,
	"ambiguous-plain": `---\nversion: 1.10\noctal: 0123\nyesno: yes\ntilde: ~\ndate_like: 2026-01-15\n---${body}`,
	"unicode": `---\ntitle: Caf\u00e9 \u2014 na\u00efve \ud83d\ude00\ntags:\n  - \u65e5\u672c\u8a9e\n---${body}`,
	"key-styles": `---\n"quoted key": 1\nkey with spaces: 2\nCamelCase: 3\nkebab-case: 4\n---${body}`,
	"trailing-spaces": `---\nstatus: design   \ncreated: 2026-01-15\t\n---${body}`,
	"tags-inline-string": `---\ntags: project, ai\n---${body}`,
	"anchors": `---\nbase: &b\n  a: 1\nother: *b\n---${body}`,

	// Block boundaries.
	"empty-block": `---\n---${body}`,
	"no-frontmatter": `# Title\n\nBody text.\n`,
	"frontmatter-only-no-trailing-newline": `---\nstatus: design\n---`,
	"crlf": `---\r\nstatus: design\r\ntags:\r\n  - project\r\n---\r\n\r\n# Title\r\n`,
	"body-starts-immediately": `---\nstatus: design\n---\nBody right after.\n`,
	"body-contains-rule": `---\nstatus: design\n---\n\nText\n\n---\n\nMore text\n`,
};

/** The operations compared, in `update_frontmatter` terms. */
export const ops = {
	"no-op": { set: {}, remove: [] },
	"set-existing-scalar": { set: { status: "done" }, remove: [] },
	"add-scalar": { set: { reviewed: true }, remove: [] },
	"add-string-needing-quotes": { set: { source: "[[Some Note]]" }, remove: [] },
	"set-list": { set: { tags: ["project", "ai", "added"] }, remove: [] },
	"add-nested": { set: { meta2: { owner: "me", refs: ["a", "b"] } }, remove: [] },
	"remove-key": { set: {}, remove: ["status"] },
};
