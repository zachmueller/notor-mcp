// Size limits for what the read tools return.
//
// Claude Code does not return an MCP result that is over its output cap. It saves the
// result to a file in its own project folder and tells the model to read that file
// with the built-in tools, where notor-mcp can no longer apply `excludePaths` or attach
// a warning (spike 07). The cap is a token limit and was not measured: a 45 KB result
// passed and a 154 KB result did not. Everything here stays well below the size that
// is known to pass.

/**
 * Largest `read_note` page, in UTF-8 bytes. Bytes rather than characters, because a
 * note in a script that takes three bytes per character also takes more tokens per
 * character.
 */
export const READ_PAGE_MAX_BYTES = 24_000;

/** `search_vault`: files per page by default, and the most a call may ask for. */
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 200;
/** `search_vault`: matching lines shown per file (Notor's `MAX_MATCHES_PER_FILE`). */
export const SEARCH_MAX_LINES_PER_FILE = 10;
/** `search_vault`: a longer line is cut to a window of this many characters. */
export const SEARCH_LINE_MAX_CHARS = 240;
/** `search_vault`: characters kept before the match when a line is cut. */
export const SEARCH_LINE_LEAD_CHARS = 80;
/** `search_vault`: the page ends early once the result reaches this many characters. */
export const SEARCH_MAX_CHARS = 16_000;

/** `list_vault`: items per page by default, and the most a call may ask for. */
export const LIST_DEFAULT_LIMIT = 50;
export const LIST_MAX_LIMIT = 500;

/** `get_backlinks`: paths returned by default, and the most a call may ask for. */
export const BACKLINKS_DEFAULT_LIMIT = 50;
export const BACKLINKS_MAX_LIMIT = 500;

/** `get_outlinks`: entries shown per section. */
export const OUTLINKS_MAX = 200;
