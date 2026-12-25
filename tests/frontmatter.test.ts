import { describe, expect, test } from "bun:test";

import { coerceBoolean, parseFrontmatter } from "../src/core/frontmatter.ts";

describe("parseFrontmatter", () => {
  test("returns no frontmatter when the file does not start with ---", () => {
    const result = parseFrontmatter("# Just Markdown\n");
    expect(result.hasFrontmatter).toBe(false);
    expect(result.data).toEqual({});
    expect(result.error).toBeUndefined();
  });

  test("parses scalars, quoted values, nested metadata and lists", () => {
    const result = parseFrontmatter(`---
name: "Git: Release"
description: Prepare release notes
metadata:
  opencode/autoinvoke: false
  author: someone
tags:
  - release
  - git
version: 2
---

# Body

Content here.
`);
    expect(result.error).toBeUndefined();
    expect(result.data.name).toBe("Git: Release");
    expect(result.data.description).toBe("Prepare release notes");
    expect(result.data.version).toBe(2);
    expect(result.data.metadata).toEqual({ "opencode/autoinvoke": false, author: "someone" });
    expect(result.body).toContain("# Body");
    expect(result.body).not.toContain("name:");
  });

  test("parses folded and literal block scalars", () => {
    const folded = parseFrontmatter(`---
description: >
  Prepare release notes
  and version bumps.
---
body`);
    expect(folded.data.description).toBe("Prepare release notes and version bumps.");

    const literal = parseFrontmatter(`---
description: |
  Line one
  Line two
---
body`);
    expect(literal.data.description).toBe("Line one\nLine two");
  });

  test("handles single quotes, escapes and inline comments", () => {
    const result = parseFrontmatter(`---
name: 'It''s fine'
description: "Guard #123" # trailing comment
plain: value # comment
---
`);
    expect(result.data.name).toBe("It's fine");
    expect(result.data.description).toBe("Guard #123");
    expect(result.data.plain).toBe("value");
  });

  test("handles CRLF line endings and a leading BOM", () => {
    const result = parseFrontmatter("\uFEFF---\r\nname: CRLF Skill\r\ndescription: Works\r\n---\r\nBody\r\n");
    expect(result.error).toBeUndefined();
    expect(result.data.name).toBe("CRLF Skill");
    expect(result.body).toContain("Body");
  });

  test("accepts ... as a closing delimiter", () => {
    const result = parseFrontmatter("---\nname: Dots\n...\nbody");
    expect(result.data.name).toBe("Dots");
    expect(result.body).toBe("body");
  });

  test("reports unterminated frontmatter", () => {
    const result = parseFrontmatter("---\nname: Broken\nno closing delimiter\n");
    expect(result.hasFrontmatter).toBe(true);
    expect(result.error).toContain("unterminated frontmatter");
    expect(result.data).toEqual({});
  });

  test("parses nested opencode metadata", () => {
    const result = parseFrontmatter(`---
metadata:
  opencode:
    autoinvoke: false
---
`);
    expect(result.data.metadata).toEqual({ opencode: { autoinvoke: false } });
  });
});

describe("coerceBoolean", () => {
  test("accepts booleans and common strings", () => {
    expect(coerceBoolean(true)).toBe(true);
    expect(coerceBoolean("false")).toBe(false);
    expect(coerceBoolean(" TRUE ")).toBe(true);
    expect(coerceBoolean("maybe")).toBeUndefined();
    expect(coerceBoolean(1)).toBeUndefined();
  });
});
