import { describe, expect, it } from "vitest";
import { isoTime, parseTimeBound, parseTimeBounds, withinBounds } from "./time-bound.js";

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("parseTimeBound", () => {
	it("takes an empty value as no bound", () => {
		expect(parseTimeBound("", NOW)).toBeNull();
		expect(parseTimeBound("   ", NOW)).toBeNull();
	});

	it("counts a duration back from now", () => {
		expect(parseTimeBound("7d", NOW)).toBe(NOW - 7 * DAY);
		expect(parseTimeBound("24h", NOW)).toBe(NOW - 24 * HOUR);
		expect(parseTimeBound("2h30m", NOW)).toBe(NOW - 2 * HOUR - 30 * MINUTE);
		expect(parseTimeBound("1d12h5m", NOW)).toBe(NOW - DAY - 12 * HOUR - 5 * MINUTE);
		expect(parseTimeBound("3D", NOW)).toBe(NOW - 3 * DAY);
	});

	it("takes a zero duration as no bound, as Notor does", () => {
		expect(parseTimeBound("0d", NOW)).toBeNull();
	});

	it("parses an ISO 8601 time", () => {
		expect(parseTimeBound("2026-05-01T00:00:00Z", NOW)).toBe(Date.UTC(2026, 4, 1));
		expect(parseTimeBound("2026-05-01", NOW)).toBe(Date.UTC(2026, 4, 1));
	});

	it("rejects anything else and says what is accepted", () => {
		for (const value of ["last week", "7 days", "d", "30m2h"]) {
			expect(() => parseTimeBound(value, NOW), value).toThrow(/Invalid time filter value.*ISO 8601.*'7d'/);
		}
	});
});

describe("parseTimeBounds", () => {
	it("returns both bounds, or the message for a bad one", () => {
		expect(parseTimeBounds("7d", undefined, NOW)).toEqual({ after: NOW - 7 * DAY, before: null });
		expect(parseTimeBounds("", "1h", NOW)).toEqual({ after: null, before: NOW - HOUR });
		expect(parseTimeBounds("7d", "yesterday", NOW)).toMatch(/"yesterday"/);
	});
});

describe("withinBounds", () => {
	it("keeps what lies between the bounds, ends included", () => {
		const bounds = { after: 100, before: 200 };
		expect([99, 100, 150, 200, 201].map((t) => withinBounds(t, bounds))).toEqual([false, true, true, true, false]);
		expect(withinBounds(5, { after: null, before: null })).toBe(true);
	});
});

describe("isoTime", () => {
	it("prints UTC without milliseconds", () => {
		expect(isoTime(Date.UTC(2026, 11, 20, 9, 8, 7, 654))).toBe("2026-12-20T09:08:07Z");
	});
});
