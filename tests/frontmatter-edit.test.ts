import { describe, expect, test } from "bun:test";

import { parseFrontmatter } from "../src/core/frontmatter.ts";
import { updateSkillFrontmatter } from "../src/core/frontmatter-edit.ts";

describe("updateSkillFrontmatter", () => {
  test("updates an existing description and leaves the body untouched", () => {
    const before = `---
name: Release Helper
description: Old description
# keep this comment
---

# Body

Do things.
`;
    const after = updateSkillFrontmatter(before, { description: "New description" });
    expect(after).toContain("description: New description");
    expect(after).not.toContain("Old description");
    expect(after).toContain("# keep this comment");
    expect(after).toContain("# Body\n\nDo things.");
    expect(parseFrontmatter(after).data.description).toBe("New description");
    expect(parseFrontmatter(after).data.name).toBe("Release Helper");
  });

  test("adds missing scalar fields and removes keys when given an empty string", () => {
    const before = "---\nname: Only Name\n---\nBody\n";
    const withDescription = updateSkillFrontmatter(before, { description: "Added: with colon" });
    expect(parseFrontmatter(withDescription).data.description).toBe("Added: with colon");

    const removed = updateSkillFrontmatter(withDescription, { name: "" });
    expect(parseFrontmatter(removed).data.name).toBeUndefined();
    expect(parseFrontmatter(removed).data.description).toBe("Added: with colon");
    expect(removed).toContain("Body");
  });

  test("replaces block-scalar descriptions without leaving stray lines", () => {
    const before = `---
description: >
  Old folded text
  over two lines
name: Keep
---
Body
`;
    const after = updateSkillFrontmatter(before, { description: "Short" });
    const parsed = parseFrontmatter(after);
    expect(parsed.error).toBeUndefined();
    expect(parsed.data.description).toBe("Short");
    expect(parsed.data.name).toBe("Keep");
    expect(after).not.toContain("Old folded text");
    expect(parsed.body.trim()).toBe("Body");
  });

  test("quotes descriptions with special characters and round-trips them", () => {
    const before = "---\nname: Demo\n---\nBody\n";
    const description = 'Use when "quoted" #hash and trailing: colon';
    const after = updateSkillFrontmatter(before, { description });
    expect(parseFrontmatter(after).data.description).toBe(description);
    expect(parseFrontmatter(after).error).toBeUndefined();
  });

  test("sets autoinvoke false by adding metadata when absent", () => {
    const before = "---\nname: Demo\ndescription: Demo skill\n---\nBody\n";
    const after = updateSkillFrontmatter(before, { autoinvoke: false });
    expect(after).toContain("metadata:");
    expect(after).toContain("  opencode/autoinvoke: false");
    expect(parseFrontmatter(after).data.metadata).toEqual({ "opencode/autoinvoke": false });
  });

  test("updates an existing one-level opencode/autoinvoke value", () => {
    const before = "---\ndescription: Demo\nmetadata:\n  opencode/autoinvoke: false\n  author: me\n---\nBody\n";
    const after = updateSkillFrontmatter(before, { autoinvoke: true });
    expect(after).toContain("  opencode/autoinvoke: true");
    expect(after).toContain("  author: me");
    expect(parseFrontmatter(after).data.metadata).toEqual({ "opencode/autoinvoke": true, author: "me" });
  });

  test("updates nested metadata.opencode.autoinvoke", () => {
    const before = "---\ndescription: Demo\nmetadata:\n  opencode:\n    autoinvoke: false\n---\nBody\n";
    const after = updateSkillFrontmatter(before, { autoinvoke: true });
    expect(after).toContain("    autoinvoke: true");
    expect(parseFrontmatter(after).data.metadata).toEqual({ opencode: { autoinvoke: true } });
  });

  test("adds opencode/autoinvoke under existing metadata with other keys", () => {
    const before = "---\ndescription: Demo\nmetadata:\n  author: me\n  tags: x\n---\nBody\n";
    const after = updateSkillFrontmatter(before, { autoinvoke: false });
    expect(after).toContain("  opencode/autoinvoke: false");
    expect(parseFrontmatter(after).data.metadata).toEqual({ "opencode/autoinvoke": false, author: "me", tags: "x" });
  });

  test("adds frontmatter when the file has none", () => {
    const before = "# Plain skill\n\nJust markdown.\n";
    const after = updateSkillFrontmatter(before, { description: "Added description", autoinvoke: false });
    expect(after.startsWith("---\n")).toBe(true);
    const parsed = parseFrontmatter(after);
    expect(parsed.error).toBeUndefined();
    expect(parsed.data.description).toBe("Added description");
    expect(parsed.data.metadata).toEqual({ "opencode/autoinvoke": false });
    expect(parsed.body).toContain("# Plain skill");
    expect(parsed.body).toContain("Just markdown.");
  });

  test("preserves CRLF line endings and BOM", () => {
    const before = "\uFEFF---\r\nname: Demo\r\ndescription: Old\r\n---\r\nBody\r\n";
    const after = updateSkillFrontmatter(before, { description: "New" });
    expect(after.startsWith("\uFEFF")).toBe(true);
    expect(after).toContain("\r\n");
    expect(after).not.toMatch(/(?<!\r)\n/);
    expect(parseFrontmatter(after).data.description).toBe("New");
  });

  test("throws on unterminated frontmatter", () => {
    expect(() => updateSkillFrontmatter("---\nname: Broken\n", { description: "x" })).toThrow(/unterminated|no closing/i);
  });

  test("returns the same text when nothing changes", () => {
    const before = "---\nname: Demo\n---\nBody\n";
    expect(updateSkillFrontmatter(before, {})).toBe(before);
    expect(updateSkillFrontmatter(before, { description: "" })).toBe(before);
  });
});
