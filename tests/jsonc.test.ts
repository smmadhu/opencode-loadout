import { describe, expect, test } from "bun:test";

import { parseJsonc } from "../src/core/jsonc.ts";

describe("parseJsonc", () => {
  test("parses comments and trailing commas", () => {
    const result = parseJsonc(`{
      // line comment
      "$schema": "https://opencode.ai/config.json",
      "mcp": {
        "servers": {
          "demo": { "type": "local", "command": ["npx", "-y", "demo"], },
        },
      },
      /* block
         comment */
    }`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      $schema: "https://opencode.ai/config.json",
      mcp: { servers: { demo: { type: "local", command: ["npx", "-y", "demo"] } } },
    });
  });

  test("keeps comment markers and commas inside strings", () => {
    const result = parseJsonc(
      `{"url": "https://example.com/a//b", "note": "/* not a comment */", "list": "a, ]", "brace": "}{"}`,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      url: "https://example.com/a//b",
      note: "/* not a comment */",
      list: "a, ]",
      brace: "}{",
    });
  });

  test("handles escaped quotes and backslashes before a string end", () => {
    const result = parseJsonc(`{"path": "C:\\\\dir\\\\", "quote": "say \\"hi\\""}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.value as Record<string, string>).path).toBe("C:\\dir\\");
    expect((result.value as Record<string, string>).quote).toBe('say "hi"');
  });

  test("strips a BOM", () => {
    const result = parseJsonc(`\uFEFF{"a": 1}`);
    expect(result).toEqual({ ok: true, value: { a: 1 } });
  });

  test("reports an unterminated block comment", () => {
    const result = parseJsonc(`{ "a": 1 /* never closed`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("unterminated block comment");
  });

  test("reports empty input", () => {
    expect(parseJsonc("  // only a comment\n")).toEqual({ ok: false, error: "empty config file" });
  });

  test("reports invalid JSON with a position", () => {
    const result = parseJsonc(`{\n  "a": 1,\n  "b" 2\n}`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.length).toBeGreaterThan(0);
  });
});
