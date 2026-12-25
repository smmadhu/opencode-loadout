import { afterEach, describe, expect, test } from "bun:test";

import { discoverLayers } from "../src/core/config.ts";
import { collectPolicies } from "../src/core/policy.ts";
import { buildReport } from "../src/core/report.ts";
import {
  buildToolAccessResolver,
  effectiveMcpToolName,
  evaluateToolAccess,
} from "../src/core/tools.ts";
import {
  buildMcpRows,
  filterTools,
  mcpDetailLines,
} from "../src/tui/view.ts";
import { createSandbox, sandboxPaths, type Sandbox } from "./helpers.ts";

const sandboxes: Sandbox[] = [];
function sandbox(): Sandbox {
  const sb = createSandbox();
  sandboxes.push(sb);
  return sb;
}
afterEach(() => {
  while (sandboxes.length > 0) sandboxes.pop()!.cleanup();
});

function setup() {
  const sb = sandbox();
  sb.write("home/.config/opencode/opencode.json", {
    mcp: {
      servers: {
        context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
        ctx: { type: "remote", url: "https://ctx.example.com/mcp" },
        nested: { type: "remote", url: "https://nested.example.com/mcp" },
        blocked: { type: "remote", url: "https://blocked.example.com/mcp" },
        banned: { type: "remote", url: "https://banned.example.com/mcp" },
      },
    },
    permissions: [
      { action: "tool.use", resource: "context7_*", effect: "ask" },
      { action: "tool.use", resource: "context7_get_library_docs:*", effect: "allow" },
      { action: "tool.use", resource: "blocked_*:*", effect: "deny" },
    ],
    permission: {
      "ctx_*": "deny",
      "nested_*": { "*": "ask" },
    },
    policies: [
      { action: "tool.use", resource: "blocked_*:*", effect: "deny" },
      { action: "mcp.use", resource: "banned", effect: "deny" },
    ],
  });
  const paths = sandboxPaths(sb);
  return {
    sb,
    layers: discoverLayers(paths),
    policies: collectPolicies(paths),
    report: buildReport(paths),
  };
}

describe("per-tool permission and policy evaluation", () => {
  test("computes effective MCP tool names", () => {
    expect(effectiveMcpToolName("context7", "resolve-library-id")).toBe("context7_resolve-library-id");
    expect(effectiveMcpToolName("my.server", "run")).toBe("my_server_run");
  });

  test("evaluates tool.use rules, legacy permission maps and policy blocks", () => {
    const { layers, policies } = setup();

    const ask = evaluateToolAccess("context7", "resolve-library-id", layers, policies);
    expect(ask.effectiveName).toBe("context7_resolve-library-id");
    expect(ask.status).toBe("ask");
    expect(ask.permission).toMatchObject({ effect: "ask", rule: { resource: "context7_*", effect: "ask" } });
    expect(ask.policy).toBeUndefined();

    const allow = evaluateToolAccess("context7", "get_library_docs", layers, policies);
    expect(allow.status).toBe("allow");
    expect(allow.permission.rule?.resource).toBe("context7_get_library_docs:*");

    const legacyDeny = evaluateToolAccess("ctx", "lookup", layers, policies);
    expect(legacyDeny.status).toBe("deny");
    expect(legacyDeny.permission.rule?.resource).toBe("ctx_*");

    const nestedAsk = evaluateToolAccess("nested", "tool", layers, policies);
    expect(nestedAsk.status).toBe("ask");
    expect(nestedAsk.permission.rule?.resource).toBe("nested_*:*");

    const policyDeny = evaluateToolAccess("blocked", "anything", layers, policies);
    expect(policyDeny.status).toBe("policy deny");
    expect(policyDeny.policy).toMatchObject({ effect: "deny", rule: { action: "tool.use", resource: "blocked_*:*" } });

    const serverDeny = evaluateToolAccess("banned", "anything", layers, policies);
    expect(serverDeny.status).toBe("policy deny");
    expect(serverDeny.serverPolicy).toMatchObject({ effect: "deny", rule: { action: "mcp.use", resource: "banned" } });

    const plain = evaluateToolAccess("other", "thing", layers, policies);
    expect(plain.status).toBe("allow");
    expect(plain.permission.rule).toBeUndefined();
  });

  test("project config overrides global tool rules", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      permissions: [{ action: "tool.use", resource: "context7_*", effect: "deny" }],
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      permissions: [{ action: "tool.use", resource: "context7_*", effect: "ask" }],
    });
    const paths = sandboxPaths(sb);
    const access = evaluateToolAccess("context7", "docs", discoverLayers(paths), collectPolicies(paths));
    expect(access.status).toBe("ask");
  });

  test("buildToolAccessResolver reads current config once", () => {
    const { sb } = setup();
    const resolve = buildToolAccessResolver(sandboxPaths(sb));
    expect(resolve("context7", "resolve-library-id").status).toBe("ask");
    expect(resolve("other", "x").status).toBe("allow");
  });
});

describe("tools in the TUI view model", () => {
  const fmt = (target: string) => target.replace(/^.*\/home\//, "~/");

  test("filters tools by name and description", () => {
    const tools = [
      { name: "click", description: "Click an element" },
      { name: "navigate", description: "Open a URL" },
    ];
    expect(filterTools(tools, "").map((tool) => tool.name)).toEqual(["click", "navigate"]);
    expect(filterTools(tools, "URL").map((tool) => tool.name)).toEqual(["navigate"]);
    expect(filterTools(tools, "CLICK").map((tool) => tool.name)).toEqual(["click"]);
    expect(filterTools(tools, "zzz")).toEqual([]);
  });

  test("shows tool permission status, rule and policy lines, filtering and collapsed descriptions", () => {
    const { report, layers, policies } = setup();
    const server = report.mcp.find((item) => item.name === "context7")!;
    const tools = [
      { name: "resolve-library-id", description: "Resolve a library id" },
      { name: "get_library_docs", description: "Fetch library docs" },
    ];
    const resolver = (tool: { name: string }) => evaluateToolAccess("context7", tool.name, layers, policies);

    const all = mcpDetailLines(server, report, 70, fmt, tools, { toolAccess: resolver });
    const allText = all.map((line) => line.text).join("\n");
    expect(allText).toContain("tools (2)");
    expect(allText).toContain("  • resolve-library-id · ask");
    expect(allText).toContain('permission ask · rule "context7_*"');
    expect(allText).toContain("  • get_library_docs · allow");
    expect(allText).toContain("Resolve a library id");
    expect(allText).toContain("Fetch library docs");
    expect(all.every((line) => line.text.length <= 70)).toBe(true);

    const filtered = mcpDetailLines(server, report, 70, fmt, tools, {
      toolQuery: "resolve",
      toolAccess: resolver,
    });
    const filteredText = filtered.map((line) => line.text).join("\n");
    expect(filteredText).toContain("tools (1/2)");
    expect(filteredText).toContain("resolve-library-id");
    expect(filteredText).not.toContain("get_library_docs");
    expect(filteredText).not.toContain("Fetch library docs");

    const noMatch = mcpDetailLines(server, report, 70, fmt, tools, { toolQuery: "zzz" });
    expect(noMatch.map((line) => line.text).join("\n")).toContain('(no tools match "zzz")');

    const collapsed = mcpDetailLines(server, report, 70, fmt, tools, {
      showToolDescriptions: false,
      toolAccess: resolver,
    });
    const collapsedText = collapsed.map((line) => line.text).join("\n");
    expect(collapsedText).toContain("descriptions hidden");
    expect(collapsedText).toContain("  • resolve-library-id · ask");
    expect(collapsedText).not.toContain("Resolve a library id");
    expect(collapsedText).not.toContain("Fetch library docs");
  });

  test("shows policy blocks per tool and wraps long names at narrow widths", () => {
    const { report, layers, policies } = setup();
    const server = report.mcp.find((item) => item.name === "blocked")!;
    const tools = [{ name: "a_very_long_tool_name_that_needs_wrapping", description: "Does things" }];
    const lines = mcpDetailLines(server, report, 30, fmt, tools, {
      toolAccess: (tool) => evaluateToolAccess("blocked", tool.name, layers, policies),
    });
    const text = lines.map((line) => line.text).join("\n");
    expect(text).toContain("policy deny");
    expect(text.replace(/\n\s+/g, " ")).toContain('blocked by policy tool.use "blocked_*:*"');
    expect(lines.every((line) => line.text.length <= 30)).toBe(true);

    const banned = report.mcp.find((item) => item.name === "banned")!;
    const bannedLines = mcpDetailLines(banned, report, 60, fmt, tools, {
      toolAccess: (tool) => evaluateToolAccess("banned", tool.name, layers, policies),
    });
    expect(bannedLines.map((line) => line.text).join("\n")).toContain('blocked by policy mcp.use "banned"');
  });

  test("shows a tools error message when the catalog is unavailable", () => {
    const { report } = setup();
    const server = report.mcp.find((item) => item.name === "context7")!;
    const text = mcpDetailLines(server, report, 70, fmt, undefined, {
      toolsError: "MCP tools could not be loaded",
    })
      .map((line) => line.text)
      .join("\n");
    expect(text).toContain("tools unavailable");
    expect(text).toContain("MCP tools could not be loaded");
  });

  test("MCP rows include loaded tool counts", () => {
    const { report } = setup();
    const rows = buildMcpRows(report, "", { context7: 2, blocked: 1 });
    expect(rows.find((row) => row.title === "context7")!.meta).toBe("remote · unknown · 2 tools");
    expect(rows.find((row) => row.title === "blocked")!.meta).toBe("remote · unknown · 1 tool");
    expect(rows.find((row) => row.title === "ctx")!.meta).toBe("remote · unknown");
  });
});
