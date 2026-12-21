// The frontmatter line splice behind `update_frontmatter`.
//
// Ported from `splitFrontmatter` and `yamlSplice` in
// spikes/05-frontmatter-formatting/run.mjs. The `yaml` package is used only to find
// each top-level key's source lines and to print a new value. Only those lines are
// replaced; everything else in the note is copied through byte for byte. Obsidian's
// `processFrontMatter` and the `yaml` Document API both rewrite lines they were not
// asked to touch in about 14% of real notes, which is why neither is used (spike 05).
//
// Changes from the spike, each a limit the design note lists:
// - Replacing or removing a key whose value holds an `&anchor` that an alias elsewhere
//   uses is refused, instead of leaving a dangling alias.
// - A fence line may end in spaces or tabs, as `stripFrontmatter` (and so `read_note`)
//   accepts. Otherwise a note that `read_note` shows with frontmatter would get a
//   second block here.
// - A note that starts with a byte-order mark is refused: whether Obsidian sees
//   frontmatter after a BOM was not checked, and a new block in front of the BOM would
//   not be frontmatter at all.

import { Document, isAlias, isMap, isScalar, parseDocument, visit, type Pair } from "yaml";

export interface FrontmatterOp {
	set: Readonly<Record<string, unknown>>;
	remove: readonly string[];
}

/** Why a splice is refused. The message is written for the model. */
export class SpliceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SpliceError";
	}
}

const FENCE = /^---[ \t]*\r?$/;

/** Where the YAML of a frontmatter block starts and ends, or null when there is none. */
export function splitFrontmatter(text: string): { yamlStart: number; yamlEnd: number; closeEnd: number } | null {
	const firstNl = text.indexOf("\n");
	if (firstNl === -1 || !FENCE.test(text.slice(0, firstNl))) return null;
	let pos = firstNl + 1;
	for (;;) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? text.length : nl;
		if (FENCE.test(text.slice(pos, lineEnd))) {
			return { yamlStart: firstNl + 1, yamlEnd: pos, closeEnd: nl === -1 ? text.length : nl + 1 };
		}
		if (nl === -1) return null;
		pos = nl + 1;
	}
}

/** Apply `set` and `remove` to a note's frontmatter, touching only those keys' lines. */
export function yamlSplice(text: string, op: FrontmatterOp): string {
	if (Object.keys(op.set).length === 0 && op.remove.length === 0) return text;
	if (text.startsWith("\uFEFF")) {
		throw new SpliceError("The note starts with a byte-order mark. notor-mcp does not edit the frontmatter of such a note.");
	}
	const fm = splitFrontmatter(text);
	const raw = fm ? text.slice(fm.yamlStart, fm.yamlEnd) : "";
	const crlf = raw.includes("\r\n") || (!fm && text.includes("\r\n"));
	const eol = crlf ? "\r\n" : "\n";
	const src = raw.replace(/\r\n/g, "\n");
	const doc = parseDocument(src);
	if (doc.errors.length > 0) {
		throw new SpliceError(`The note's frontmatter is not valid YAML, so it was left alone: ${doc.errors[0]?.message ?? "parse error"}`);
	}
	if (doc.contents != null && !isMap(doc.contents)) {
		if (!(isScalar(doc.contents) && doc.contents.value == null)) {
			throw new SpliceError("The note's frontmatter is not a list of properties (a YAML map), so it was left alone.");
		}
	}
	const items = (isMap(doc.contents) ? doc.contents.items : []) as Pair[];
	const keyOf = (pair: Pair) => (isScalar(pair.key) ? String(pair.key.value) : null);
	const findPair = (key: string) => items.find((p) => keyOf(p) === key);

	/** Source span of a top-level pair, as whole lines. */
	const span = (pair: Pair): [number, number] => {
		const keyRange = (pair.key as { range?: [number, number, number] }).range;
		const valueRange = (pair.value as { range?: [number, number, number] } | null)?.range;
		if (!keyRange) throw new SpliceError("The note's frontmatter could not be located line by line, so it was left alone.");
		const start = src.lastIndexOf("\n", keyRange[0] - 1) + 1;
		const last = Math.max(keyRange[1], valueRange?.[1] ?? 0);
		const nl = src.indexOf("\n", Math.max(last - 1, start));
		return [start, nl === -1 ? src.length : nl + 1];
	};

	// An alias elsewhere in the block that points at an anchor inside a pair that is
	// about to be replaced or removed would be left dangling.
	const aliased = new Set<string>();
	visit(doc, { Alias: (_, node) => { if (isAlias(node)) aliased.add(node.source); } });
	const guardAnchors = (key: string, pair: Pair) => {
		if (aliased.size === 0) return;
		let used: string | null = null;
		visit(pair.value as never, (_, node) => {
			const anchor = (node as { anchor?: string } | null)?.anchor;
			if (anchor && aliased.has(anchor)) used = anchor;
		});
		if (used !== null) {
			throw new SpliceError(
				`The value of "${key}" holds the anchor &${used}, which another property uses as *${used}. Changing or removing "${key}" would break that, so nothing was changed.`,
			);
		}
	};

	const render = (key: string, value: unknown) => new Document({ [key]: value }).toString({ lineWidth: 0 });
	const edits: Array<[number, number, string]> = [];
	const appended: string[] = [];
	for (const [key, value] of Object.entries(op.set)) {
		const pair = findPair(key);
		if (pair) {
			guardAnchors(key, pair);
			edits.push([...span(pair), render(key, value)]);
		} else {
			appended.push(render(key, value));
		}
	}
	for (const key of op.remove) {
		if (key in op.set) continue;
		const pair = findPair(key);
		if (!pair) continue;
		guardAnchors(key, pair);
		edits.push([...span(pair), ""]);
	}

	let out = src;
	for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) {
		out = out.slice(0, start) + replacement + out.slice(end);
	}
	if (appended.length > 0) out = (out === "" || out.endsWith("\n") ? out : `${out}\n`) + appended.join("");
	if (crlf) out = out.replace(/\n/g, "\r\n");
	if (fm) return text.slice(0, fm.yamlStart) + out + text.slice(fm.yamlEnd);
	return out === "" ? text : `---${eol}${out}---${eol}${text}`;
}
