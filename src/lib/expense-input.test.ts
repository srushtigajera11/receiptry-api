// Unit tests for parsing the review form's fields. Run: npm test
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNullableDate, parseNullableMinor, parseNullableText } from "./expense-input.ts";

describe("parseNullableText", () => {
  it("trims, and turns empty into null", () => {
    assert.equal(parseNullableText("  Office World  ", "Supplier", 255), "Office World");
    assert.equal(parseNullableText("", "Supplier", 255), null);
    assert.equal(parseNullableText("   ", "Supplier", 255), null);
    assert.equal(parseNullableText(null, "Supplier", 255), null);
  });

  it("rejects non-text and over-long values with a message for the reviewer", () => {
    assert.throws(() => parseNullableText(42, "Supplier", 255), /Supplier must be text/);
    assert.throws(() => parseNullableText("INRX", "Currency", 3), /at most 3 characters/);
  });
});

describe("parseNullableMinor", () => {
  it("accepts whole minor units only", () => {
    assert.equal(parseNullableMinor(289100, "Total"), 289100);
    assert.equal(parseNullableMinor(null, "Total"), null);
    assert.throws(() => parseNullableMinor(2891.5, "Total"), /integer minor-unit/);
    assert.throws(() => parseNullableMinor("289100", "Total"), /integer minor-unit/);
    assert.throws(() => parseNullableMinor(Number.MAX_SAFE_INTEGER + 1, "Total"), /integer minor-unit/);
  });
});

describe("parseNullableDate", () => {
  it("accepts real calendar dates in YYYY-MM-DD", () => {
    assert.equal(parseNullableDate("2026-12-10")?.toISOString(), "2026-12-10T00:00:00.000Z");
    assert.equal(parseNullableDate(""), null);
  });

  it("rejects other formats and dates that don't exist", () => {
    assert.throws(() => parseNullableDate("10/12/2026"), /YYYY-MM-DD/);
    assert.throws(() => parseNullableDate("2026-02-30"), /invalid/);
  });
});
