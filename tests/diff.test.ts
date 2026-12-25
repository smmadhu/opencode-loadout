import { describe, expect, test } from "bun:test";

import { lineDiff } from "../src/core/diff.ts";

describe("lineDiff", () => {
  test("returns nothing for identical text", () => {
    expect(lineDiff("a\nb\n", "a\nb\n")).toEqual([]);
    expect(lineDiff("", "")).toEqual([]);
  });

  test("new and deleted files", () => {
    expect(lineDiff("", "a\nb\n")).toEqual(["+ a", "+ b"]);
    expect(lineDiff("a\nb\n", "")).toEqual(["- a", "- b"]);
  });

  test("modified line with context", () => {
    const before = ["one", "two", "three", "four", "five"].join("\n");
    const after = ["one", "two", "THREE", "four", "five"].join("\n");
    expect(lineDiff(before, after)).toEqual(["  one", "  two", "- three", "+ THREE", "  four", "  five"]);
  });

  test("collapses distant unchanged lines into an ellipsis", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const after = [...before];
    after[0] = "LINE 1";
    after[19] = "LINE 20";
    const diff = lineDiff(before.join("\n"), after.join("\n"));
    expect(diff).toContain("- line 1");
    expect(diff).toContain("+ LINE 1");
    expect(diff).toContain("- line 20");
    expect(diff).toContain("+ LINE 20");
    expect(diff).toContain("  …");
    expect(diff.some((line) => line === "  line 10")).toBe(false);
  });

  test("handles CRLF input and insertions", () => {
    const diff = lineDiff("a\r\nb\r\n", "a\r\nx\r\nb\r\n");
    expect(diff).toEqual(["  a", "+ x", "  b"]);
  });
});
