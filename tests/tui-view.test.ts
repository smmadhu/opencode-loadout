import { afterEach, describe, expect, test } from "bun:test";

import { buildReport } from "../src/core/report.ts";
import type { Report, RuntimeInfo, Skill } from "../src/core/types.ts";
import {
  buildDiagnosticRows,
  buildMcpRows,
  buildSkillRows,
  computeLayout,
  diagnosticBadge,
  diagnosticDetailLines,
  filterMcpServers,
  filterSkills,
  mcpBadge,
  mcpDetailLines,
  windowDetail,
  moveIndex,
  normalizeTab,
  skillBadge,
  skillDetailLines,
  summaryText,
  truncateText,
  windowStart,
  wrapDisplayText,
} from "../src/tui/view.ts";
import { createSandbox, sandboxPaths, skillDoc, type Sandbox } from "./helpers.ts";

const sandboxes: Sandbox[] = [];
function sandbox(): Sandbox {
  const sb = createSandbox();
  sandboxes.push(sb);
  return sb;
}
afterEach(() => {
  while (sandboxes.length > 0) sandboxes.pop()!.cleanup();
});

function makeReport(): { sb: Sandbox; report: Report } {
  const sb = sandbox();
  sb.write("home/.config/opencode/opencode.json", {
    mcp: {
      servers: {
        authy: { type: "remote", url: "https://auth.example.com/mcp" },
        broken: { type: "remote", url: "https://broken.example.com/mcp" },
        connected: {
          type: "local",
          command: ["npx", "connected-mcp"],
          environment: { TOKEN: "{env:LOADOUT_TUI_UNSET}", SECRET: "hunter2" },
        },
        off: { type: "local", command: ["echo", "off"], disabled: true },
        oops: { type: "remote" },
        shared: { type: "local", command: ["echo", "global-shared"] },
      },
    },
    permissions: [{ action: "skill", resource: "deny-*", effect: "deny" }],
  });
  sb.write("home/work/demo/.opencode/opencode.json", {
    mcp: { servers: { shared: { type: "remote", url: "https://shared.example.com/mcp" } } },
  });

  const root = "home/work/demo/.opencode/skills";
  sb.write(`${root}/alpha/SKILL.md`, skillDoc("name: Alpha Skill\ndescription: Release notes and git helper"));
  sb.write(`${root}/beta/SKILL.md`, skillDoc("description: Hidden beta\nmetadata:\n  opencode/autoinvoke: false"));
  sb.write(`${root}/gamma/SKILL.md`, skillDoc("name: Gamma"));
  sb.write(`${root}/Bad_ID/SKILL.md`, skillDoc("description: Non portable id"));
  sb.write(`${root}/deny-me/SKILL.md`, skillDoc("description: Denied skill"));
  sb.write("home/.config/opencode/skills/alpha/SKILL.md", skillDoc("description: Global alpha description"));

  const runtime: RuntimeInfo = {
    available: true,
    location: sb.projectDir,
    servers: [
      { name: "connected", status: { status: "connected" } },
      { name: "broken", status: { status: "failed", error: "boom" } },
      { name: "authy", status: { status: "needs_auth", error: "sign in first" } },
      { name: "off", status: { status: "disabled" } },
      { name: "shared", status: { status: "connected" } },
    ],
    skills: [],
    skillsLoaded: false,
  };

  const report = buildReport({ ...sandboxPaths(sb), runtime });
  return { sb, report };
}

function server(report: Report, name: string) {
  const found = report.mcp.find((item) => item.name === name);
  if (!found) throw new Error(`missing server ${name}`);
  return found;
}

function skill(report: Report, id: string) {
  const found = report.skills.find((item) => item.id === id);
  if (!found) throw new Error(`missing skill ${id}`);
  return found;
}

describe("badges", () => {
  test("MCP badges reflect config and live status", () => {
    const { report } = makeReport();
    expect(mcpBadge(server(report, "connected"), true)).toEqual({ symbol: "✓", label: "connected", tone: "success" });
    expect(mcpBadge(server(report, "broken"), true)).toEqual({ symbol: "✗", label: "failed", tone: "error" });
    expect(mcpBadge(server(report, "authy"), true)).toEqual({ symbol: "!", label: "needs auth", tone: "warning" });
    expect(mcpBadge(server(report, "off"), true)).toEqual({ symbol: "○", label: "disabled", tone: "muted" });
    expect(mcpBadge(server(report, "oops"), true)).toEqual({ symbol: "?", label: "not loaded", tone: "warning" });

    const offline = { ...server(report, "connected"), runtimeStatus: undefined };
    expect(mcpBadge(offline, false)).toEqual({ symbol: "·", label: "unknown", tone: "muted" });

    const pending = { ...offline, runtimeStatus: { status: "pending" } };
    expect(mcpBadge(pending, true)).toEqual({ symbol: "…", label: "connecting", tone: "info" });

    const disconnected = { ...offline, runtimeStatus: { status: "disabled" } };
    expect(mcpBadge(disconnected, true)).toEqual({ symbol: "○", label: "disconnected", tone: "muted" });
  });

  test("skill badges cover denied, hidden, ask and advertised", () => {
    const { report } = makeReport();
    const alpha = skill(report, "alpha");
    expect(skillBadge(alpha)).toEqual({ symbol: "✓", label: "advertised to model", tone: "success" });
    expect(skillBadge(skill(report, "beta"))).toEqual({
      symbol: "○",
      label: "hidden from model (autoinvoke: false)",
      tone: "muted",
    });
    expect(skillBadge(skill(report, "deny-me"))).toEqual({
      symbol: "⊘",
      label: "denied by permission rule",
      tone: "error",
    });
    const ask = { ...alpha, permission: { effect: "ask", rule: { resource: "ask-*", effect: "ask" } } } as Skill;
    expect(skillBadge(ask)).toEqual({ symbol: "!", label: "asks before loading", tone: "warning" });
  });

  test("diagnostic badges", () => {
    expect(diagnosticBadge("error")).toEqual({ symbol: "✗", label: "error", tone: "error" });
    expect(diagnosticBadge("warn")).toEqual({ symbol: "!", label: "warning", tone: "warning" });
    expect(diagnosticBadge("info")).toEqual({ symbol: "i", label: "info", tone: "info" });
  });
});

describe("filtering and rows", () => {
  test("filters MCP servers across fields, case-insensitively", () => {
    const { report } = makeReport();
    expect(filterMcpServers(report.mcp, "remote").map((item) => item.name)).toEqual(["authy", "broken", "oops", "shared"]);
    expect(filterMcpServers(report.mcp, "ECHO").map((item) => item.name)).toEqual(["off"]);
    expect(filterMcpServers(report.mcp, "npx").map((item) => item.name)).toEqual(["connected"]);
    expect(filterMcpServers(report.mcp, "  ")).toHaveLength(report.mcp.length);
    expect(filterMcpServers(report.mcp, "no-such-thing")).toEqual([]);
  });

  test("filters skills across id, name, description, scope, origin and path", () => {
    const { report } = makeReport();
    expect(filterSkills(report.skills, "GIT HELPER").map((item) => item.id)).toEqual(["alpha"]);
    expect(filterSkills(report.skills, "bad_").map((item) => item.id)).toEqual(["Bad_ID"]);
    expect(filterSkills(report.skills, "global alpha").map((item) => item.id)).toEqual([]); // shadowed copy is not listed
    expect(filterSkills(report.skills, "deny-").map((item) => item.id)).toEqual(["deny-me"]);
  });

  test("row models carry title, meta, tone and badge", () => {
    const { report } = makeReport();
    const mcpRows = buildMcpRows(report, "");
    expect(mcpRows.map((row) => row.title)).toEqual(["authy", "broken", "connected", "off", "oops", "shared"]);
    const connected = mcpRows.find((row) => row.title === "connected")!;
    expect(connected.meta).toBe("local · connected");
    expect(connected.metaTone).toBe("success");
    expect(connected.server.name).toBe("connected");

    const skillRows = buildSkillRows(report, "");
    const byId = new Map(skillRows.map((row) => [row.title, row]));
    expect(byId.get("alpha")!.meta).toBe("project · shadows 1");
    expect(byId.get("beta")!.meta).toBe("project · hidden");
    expect(byId.get("deny-me")!.meta).toBe("project · denied");
    expect(byId.get("gamma")!.meta).toBe("project");
  });

  test("diagnostic rows are sorted errors → warnings → info and carry entity meta", () => {
    const { report } = makeReport();
    const rows = buildDiagnosticRows(report, (p) => `~${p}`);
    expect(rows.length).toBe(report.diagnostics.length);
    expect(rows[0]!.title).toBe("mcp.url.invalid");
    expect(rows[0]!.meta).toBe("oops");
    expect(rows[0]!.badge.tone).toBe("error");
    expect(rows.some((row) => row.title === "skill.shadowed" && row.meta === "alpha")).toBe(true);
    const levels = rows.map((row) => row.diagnostic.level);
    expect(levels.indexOf("info")).toBeGreaterThan(levels.lastIndexOf("warn"));
  });

  test("summary text pluralizes and has a compact variant", () => {
    const { report } = makeReport();
    const text = summaryText(report);
    expect(text.startsWith("6 MCP (2 connected) · 5 skills · 0 agents · ")).toBe(true);
    expect(text).toContain(`${report.summary.errors} errors`);
    expect(text).toContain(`${report.summary.warnings} warnings`);
    expect(text).toContain(`${report.summary.info} info`);

    const compact = summaryText(report, true);
    expect(compact.startsWith("6 MCP · 5 skills · 0 agents · ")).toBe(true);

    const singular: Report = { ...report, summary: { errors: 1, warnings: 1, info: 0 } };
    expect(summaryText(singular)).toContain("1 error · 1 warning · 0 info");
  });
});

describe("layout, windowing and text helpers", () => {
  test("wide layout splits side-by-side without exceeding the terminal width", () => {
    const layout = computeLayout(120, 36);
    expect(layout.wide).toBe(true);
    expect(layout.contentHeight).toBe(31);
    expect(layout.listWidth).toBe(52);
    expect(layout.detailWidth).toBe(67);
    expect(layout.listWidth + 1 + layout.detailWidth).toBe(120);
    expect(layout.listRows).toBe(30);
    expect(layout.detailRows).toBe(30);
    expect(layout.detailInnerWidth).toBe(63);
  });

  test("narrow layout stacks list above detail and clamps tiny terminals", () => {
    const narrow = computeLayout(80, 28);
    expect(narrow.wide).toBe(false);
    expect(narrow.contentHeight).toBe(23);
    expect(narrow.listWidth).toBe(80);
    expect(narrow.listHeight + narrow.detailHeight).toBe(23);
    expect(narrow.listRows).toBe(narrow.listHeight - 1);
    expect(narrow.detailRows).toBe(narrow.detailHeight - 1);
    expect(narrow.detailInnerWidth).toBe(76);

    const tiny = computeLayout(60, 8);
    expect(tiny.contentHeight).toBe(4);
    expect(tiny.listRows).toBeGreaterThanOrEqual(1);
    expect(tiny.detailRows).toBeGreaterThanOrEqual(1);
    expect(tiny.detailInnerWidth).toBeGreaterThanOrEqual(10);
  });

  test("windowStart keeps the selection visible and clamps to the end", () => {
    expect(windowStart(0, 109, 30)).toBe(0);
    expect(windowStart(14, 109, 30)).toBe(0);
    expect(windowStart(15, 109, 30)).toBe(0);
    expect(windowStart(50, 109, 30)).toBe(35);
    expect(windowStart(108, 109, 30)).toBe(79);
    expect(windowStart(2, 5, 30)).toBe(0);
    expect(windowStart(4, 5, 1)).toBe(4);
    expect(windowStart(0, 0, 10)).toBe(0);
  });

  test("moveIndex wraps or clamps as requested", () => {
    expect(moveIndex(0, -1, 5)).toBe(4);
    expect(moveIndex(4, 1, 5)).toBe(0);
    expect(moveIndex(0, -1, 5, false)).toBe(0);
    expect(moveIndex(4, 1, 5, false)).toBe(4);
    expect(moveIndex(2, 10, 5, false)).toBe(4);
    expect(moveIndex(2, -10, 5, false)).toBe(0);
    expect(moveIndex(99, 1, 5)).toBe(0); // clamped before wrapping
    expect(moveIndex(0, 1, 0)).toBe(0);
  });

  test("truncateText shortens with an ellipsis", () => {
    expect(truncateText("hello", 10)).toBe("hello");
    expect(truncateText("hello world", 6)).toBe("hello…");
    expect(truncateText("abcdef", 1)).toBe("…");
    expect(truncateText("abcdef", 0)).toBe("");
  });

  test("wrapDisplayText wraps words, preserves newlines and hard-splits long tokens", () => {
    expect(wrapDisplayText("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapDisplayText("one\n\ntwo", 20)).toEqual(["one", "", "two"]);
    expect(wrapDisplayText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    const long = wrapDisplayText("see /very/long/path/to/some/file.md now", 10);
    expect(long.every((line) => line.length <= 10)).toBe(true);
    expect(long.join(" ").replace(/\s+/g, "")).toBe("see/very/long/path/to/some/file.mdnow");
    expect(wrapDisplayText("", 10)).toEqual([""]);
  });

  test("normalizeTab accepts known tabs and defaults to mcp", () => {
    expect(normalizeTab("mcp")).toBe("mcp");
    expect(normalizeTab("skills")).toBe("skills");
    expect(normalizeTab("agents")).toBe("agents");
    expect(normalizeTab("doctor")).toBe("doctor");
    expect(normalizeTab("bogus")).toBe("mcp");
    expect(normalizeTab(undefined)).toBe("mcp");
  });
});

describe("detail lines", () => {
  const fmt = (target: string) => target.replace(/^.*\/home\//, "~/");

  test("MCP detail shows status, command, masked env entries and diagnostics", () => {
    const { report } = makeReport();
    const width = 48;
    const connected = mcpDetailLines(server(report, "connected"), report, width, fmt);
    expect(connected[0]).toEqual({ text: "connected", tone: "base", bold: true });
    expect(connected[1]).toEqual({ text: "✓ connected", tone: "success" });
    const text = connected.map((line) => line.text).join("\n");
    expect(text).toContain("command");
    expect(text).toContain("$ npx connected-mcp");
    expect(text).toContain("TOKEN={env:LOADOUT_TUI_UNSET} (unset)");
    expect(text).toContain("SECRET=*** (literal)");
    expect(text).not.toContain("hunter2");
    expect(connected.find((line) => line.text.includes("TOKEN="))!.tone).toBe("warning");
    expect(connected.find((line) => line.text.includes("SECRET="))!.tone).toBe("warning");
    expect(connected.every((line) => line.text.length <= width)).toBe(true);

    const broken = mcpDetailLines(server(report, "broken"), report, width, fmt);
    expect(broken[1]).toEqual({ text: "✗ failed", tone: "error" });
    expect(broken.some((line) => line.text === "boom" && line.tone === "error")).toBe(true);
    expect(broken.some((line) => line.text === "✗ mcp.runtime.failed" && line.tone === "error")).toBe(true);

    const authy = mcpDetailLines(server(report, "authy"), report, width, fmt);
    const authyText = authy.map((line) => line.text).join(" ");
    expect(authyText).toContain("Sign in: run /mcps in OpenCode or \"opencode mcp auth authy\"");
    expect(authy.some((line) => line.text.includes("! mcp.auth.needed") && line.tone === "warning")).toBe(true);

    const shared = mcpDetailLines(server(report, "shared"), report, width, fmt);
    const sharedText = shared.map((line) => line.text).join("\n");
    expect(sharedText).toContain("overrides 1 lower-precedence definition");
    expect(sharedText).toContain("opencode.json");
    expect(shared.some((line) => line.text.includes("mcp.overridden"))).toBe(false);

    const off = mcpDetailLines(server(report, "off"), report, width, fmt);
    expect(off[1]).toEqual({ text: "○ disabled", tone: "muted" });
    expect(off.some((line) => line.text.includes("mcp.disabled"))).toBe(false);

    const oops = mcpDetailLines(server(report, "oops"), report, width, fmt);
    const oopsText = oops.map((line) => line.text).join("\n");
    expect(oopsText).toContain("mcp.url.invalid");
    expect(oopsText).toContain("mcp.runtime.missing");
    expect(oops.every((line) => line.text.length <= width)).toBe(true);
  });

  test("MCP detail lists tools when provided", () => {
    const { report } = makeReport();
    const connected = server(report, "connected");
    const without = mcpDetailLines(connected, report, 60, fmt);
    expect(without.some((line) => line.text.startsWith("tools ("))).toBe(false);

    const withTools = mcpDetailLines(connected, report, 60, fmt, [
      { name: "click", description: "Click an element" },
      { name: "navigate", description: "Open a URL\nwith a newline" },
    ]);
    const text = withTools.map((line) => line.text).join("\n");
    expect(text).toContain("tools (2)");
    expect(text).toContain("  • click");
    expect(text).toContain("      Click an element");
    expect(text).toContain("  • navigate");
    expect(text).toContain("      Open a URL with a newline");

    const empty = mcpDetailLines(connected, report, 60, fmt, []);
    expect(empty.map((line) => line.text).join("\n")).toContain("(none reported yet)");
  });

  test("MCP detail wraps to narrow widths and windowDetail slices with counts", () => {
    const { report } = makeReport();
    const narrow = mcpDetailLines(server(report, "connected"), report, 20, fmt);
    expect(narrow.every((line) => line.text.length <= 20)).toBe(true);

    const view = windowDetail(narrow, 0, 4);
    expect(view.lines).toHaveLength(4);
    expect(view.hiddenBelow).toBe(narrow.length - 4);
    expect(view.hiddenAbove).toBe(0);
    expect(view.maxOffset).toBe(narrow.length - 4);

    const scrolled = windowDetail(narrow, 2, 4);
    expect(scrolled.offset).toBe(2);
    expect(scrolled.hiddenAbove).toBe(2);
    expect(scrolled.lines[0]).toEqual(narrow[2]);

    const clamped = windowDetail(narrow, 999, 4);
    expect(clamped.offset).toBe(narrow.length - 4);
    expect(clamped.hiddenBelow).toBe(0);
    expect(windowDetail(narrow, -5, 4).offset).toBe(0);
    expect(windowDetail([], 0, 4)).toMatchObject({
      lines: [],
      offset: 0,
      maxOffset: 0,
      hiddenAbove: 0,
      hiddenBelow: 0,
    });
  });

  test("skill detail shows description, provenance, shadowing and diagnostics", () => {
    const { report } = makeReport();
    const width = 48;
    const alpha = skillDetailLines(skill(report, "alpha"), report, width, fmt);
    expect(alpha[0]).toEqual({ text: "alpha", tone: "base", bold: true });
    expect(alpha[1]).toEqual({ text: "Alpha Skill", tone: "muted" });
    expect(alpha[2]).toEqual({ text: "✓ advertised to model", tone: "success" });
    const text = alpha.map((line) => line.text).join("\n");
    expect(text).toContain("Release notes and git helper");
    expect(text).toContain("shadows 1 lower-precedence definition");
    expect(text).toContain("permission allow");
    expect(alpha.some((line) => line.text.includes("skill.shadowed"))).toBe(false);
    expect(alpha.every((line) => line.text.length <= width)).toBe(true);

    const beta = skillDetailLines(skill(report, "beta"), report, width, fmt);
    expect(beta.find((line) => line.text.includes("hidden from model"))).toEqual({
      text: "○ hidden from model (autoinvoke: false)",
      tone: "muted",
    });

    const gamma = skillDetailLines(skill(report, "gamma"), report, width, fmt);
    expect(gamma.some((line) => line.text.includes("(no description") && line.tone === "warning")).toBe(true);
    expect(gamma.map((line) => line.text).join("\n")).toContain("skill.description.missing");

    const denied = skillDetailLines(skill(report, "deny-me"), report, width, fmt);
    expect(denied.find((line) => line.text.includes("denied by permission rule"))).toEqual({
      text: "⊘ denied by permission rule",
      tone: "error",
    });
    expect(denied.map((line) => line.text).join("\n")).toContain("permission deny");

    const bad = skillDetailLines(skill(report, "Bad_ID"), report, width, fmt);
    const badText = bad.map((line) => line.text).join("\n");
    expect(badText).toContain("skill.id.nonportable");
    expect(bad.every((line) => line.text.length <= width)).toBe(true);
  });

  test("diagnostic detail shows level, code, message, entity and path", () => {
    const { report } = makeReport();
    const diagnostic = report.diagnostics.find((item) => item.code === "mcp.runtime.failed")!;
    const lines = diagnosticDetailLines(diagnostic, 40, fmt);
    expect(lines[0]).toEqual({ text: "error · mcp.runtime.failed", tone: "error", bold: true });
    const text = lines.map((line) => line.text).join("\n");
    expect(text).toContain("boom");
    expect(text).toContain("entity broken");
    expect(text).toContain("path ");
    expect(lines.every((line) => line.text.length <= 40)).toBe(true);

    const narrow = diagnosticDetailLines(diagnostic, 20, fmt);
    expect(narrow.every((line) => line.text.length <= 20)).toBe(true);

    const view = windowDetail(narrow, 0, 3);
    expect(view.lines).toHaveLength(3);
    expect(view.hiddenBelow).toBe(narrow.length - 3);
    expect(view.lines[0]).toEqual(narrow[0]);
  });
});
