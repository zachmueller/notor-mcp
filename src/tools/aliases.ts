// `add_alias` (move_note): the old name appended to a note's `aliases`, the way Notor
// does it (src/extensions/builtin-tool-scaffolds/move-note.ts), but through the line
// splice instead of `processFrontMatter` (spike 05), so no other line changes. Used by
// move_note for an immediate move and by the review process after a confirmed move.

import { parse as parseYaml } from "yaml";
import { SpliceError, splitFrontmatter, yamlSplice } from "./yaml-splice.js";

/**
 * The note's text with `name` appended to its `aliases`, as Notor does: a text value
 * becomes a list, empty entries are dropped, and a name that is there already is not
 * added twice. Null when it is there already. Throws `SpliceError` when the alias can't
 * be written.
 */
export function withAlias(text: string, alias: string): string | null {
	const fm = splitFrontmatter(text);
	let data: unknown = null;
	if (fm) {
		try {
			data = parseYaml(text.slice(fm.yamlStart, fm.yamlEnd).replace(/\r\n/g, "\n"));
		} catch {
			// yamlSplice gives the reason below.
			data = null;
		}
	}
	const raw = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>)["aliases"] : undefined;
	let aliases: string[];
	if (raw === undefined || raw === null || raw === "") aliases = [];
	else if (typeof raw === "string") aliases = [raw.trim()];
	else if (Array.isArray(raw)) aliases = raw.filter((a) => a !== null && a !== undefined && a !== "").map((a) => String(a).trim());
	else throw new SpliceError(`The note's "aliases" property is neither a list nor a text, so it was left alone.`);
	if (aliases.includes(alias)) return null;
	return yamlSplice(text, { set: { aliases: [...aliases, alias] }, remove: [] });
}
