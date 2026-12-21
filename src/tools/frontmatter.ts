// Finding a note's YAML frontmatter block, to leave it out of what `read_note`
// returns. Behaviour follows Notor's `read_note` (src/extensions/builtin-tool-scaffolds/
// read-note.ts), which uses Obsidian's `getFrontMatterInfo` and then drops one newline
// after the block.

/** `---` on the first line, the YAML, and a closing `---` line. */
const FRONTMATTER = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * The note without its frontmatter block and without the one line break that follows
 * it. A note with no frontmatter is returned unchanged.
 */
export function stripFrontmatter(content: string): string {
	const match = FRONTMATTER.exec(content);
	if (!match) return content;
	return content.slice(match[0].length).replace(/^\r?\n/, "");
}
