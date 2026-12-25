import { describe, expect, test } from "bun:test";

import { shellJoin, shellQuote, shellSplit } from "../src/tui/shell.ts";

describe("shell quoting", () => {
  test("quotes only when needed", () => {
    expect(shellQuote("node")).toBe("node");
    expect(shellQuote("my server.js")).toBe("'my server.js'");
    expect(shellQuote("")).toBe("''");
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`);
  });

  test("joins and splits arguments without losing boundaries", () => {
    const cases = [
      ["node", "my server.js"],
      ["node", "server.js", "--token", "a b"],
      ["echo", "it's"],
      ["echo", 'say "hi"'],
      ["a", "", "b"],
      ["simple", "--flag=value", "https://example.com/mcp?api_key={env:KEY}"],
      ["path\\with\\slashes", "tab\tinside"],
    ];
    for (const args of cases) {
      const joined = shellJoin(args);
      expect(shellSplit(joined)).toEqual(args);
    }
  });

  test("splits common command lines", () => {
    expect(shellSplit("npx -y @modelcontextprotocol/server-everything")).toEqual([
      "npx",
      "-y",
      "@modelcontextprotocol/server-everything",
    ]);
    expect(shellSplit(`node "my server.js" '--token' abc`)).toEqual([
      "node",
      "my server.js",
      "--token",
      "abc",
    ]);
    expect(shellSplit("  spaced   out  ")).toEqual(["spaced", "out"]);
    expect(shellSplit("")).toEqual([]);
  });
});
