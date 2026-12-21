// Time bounds for `modified_after` and `modified_before`.
// Ported from `parseTimeBound` in Notor's list_vault and search_vault tools
// (src/extensions/builtin-tool-scaffolds/list-vault.ts, search-vault.ts).

const DURATION = /^(\d+d)?(\d+h)?(\d+m)?$/i;

/**
 * Turn a bound into milliseconds since the epoch. Accepts an ISO 8601 time
 * (`2026-05-01T00:00:00Z`) or a duration counted back from `now` (`7d`, `24h`,
 * `2h30m`). An empty value means no bound and gives null. Anything else throws with a
 * message that says what is accepted.
 */
export function parseTimeBound(value: string, now: number): number | null {
	const text = value.trim();
	if (text === "") return null;
	const duration = DURATION.exec(text);
	if (duration && (duration[1] || duration[2] || duration[3])) {
		const days = parseInt(duration[1] ?? "0", 10) || 0;
		const hours = parseInt(duration[2] ?? "0", 10) || 0;
		const minutes = parseInt(duration[3] ?? "0", 10) || 0;
		const total = ((days * 24 + hours) * 60 + minutes) * 60 * 1000;
		return total <= 0 ? null : now - total;
	}
	const parsed = Date.parse(text);
	if (!Number.isNaN(parsed)) return parsed;
	throw new TimeBoundError(
		`Invalid time filter value: "${value}". Expected ISO 8601 (e.g. '2026-05-01T00:00:00Z') or relative duration (e.g. '7d', '24h', '2h30m').`,
	);
}

export class TimeBoundError extends Error {}

export interface TimeBounds {
	after: number | null;
	before: number | null;
}

/** Parse both bounds. Returns the message instead when one of them is not valid. */
export function parseTimeBounds(after: string | undefined, before: string | undefined, now: number): TimeBounds | string {
	try {
		return { after: parseTimeBound(after ?? "", now), before: parseTimeBound(before ?? "", now) };
	} catch (e) {
		if (e instanceof TimeBoundError) return e.message;
		throw e;
	}
}

/** True when a modified time is inside the bounds. As in Notor, both ends are inclusive. */
export function withinBounds(mtime: number, bounds: TimeBounds): boolean {
	if (bounds.after !== null && mtime < bounds.after) return false;
	if (bounds.before !== null && mtime > bounds.before) return false;
	return true;
}

/** A modified time as Notor shows it, without the milliseconds. */
export function isoTime(mtime: number): string {
	return new Date(mtime).toISOString().replace(/\.\d{3}Z$/, "Z");
}
