import { afterEach, describe, expect, test } from "bun:test";

import {
  collectPolicies,
  policyDecision,
  policyWildcardMatch,
  statementsFromConfig,
} from "../src/core/policy.ts";
import { resolvePaths } from "../src/core/paths.ts";
import { buildReport } from "../src/core/report.ts";
import {
  buildSkillRows,
  mcpBadge,
  mcpDetailLines,
  skillBadge,
  skillDetailLines,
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

function serverConfig(names: string[]) {
  const servers: Record<string, unknown> = {};
  for (const name of names) servers[name] = { type: "local", command: ["echo", name] };
  return { mcp: { servers } };
}

describe("policy matching primitives", () => {
  test("wildcards support * and ? over the whole value", () => {
    expect(policyWildcardMatch("*", "anything")).toBe(true);
    expect(policyWildcardMatch("internal-*", "internal-tools")).toBe(true);
    expect(policyWildcardMatch("internal-*", "public")).toBe(false);
    expect(policyWildcardMatch("internal-?", "internal-1")).toBe(true);
    expect(policyWildcardMatch("internal-?", "internal-12")).toBe(false);
    expect(policyWildcardMatch("github", "github")).toBe(true);
    expect(policyWildcardMatch("github", "github-enterprise")).toBe(false);
    expect(policyWildcardMatch("a.b", "axb")).toBe(false); // regex chars are escaped
  });

  test("statementsFromConfig parses policies, legacy experimental.policies and legacy integration.use", () => {
    const parsed = statementsFromConfig(
      {
        experimental: {
          policies: [
            { action: "integration.use", resource: "mcp:legacy-server", effect: "deny" },
            { action: "mcp.use", resource: "from-experimental", effect: "deny" },
          ],
        },
        policies: [
          { action: "integration.use", resource: "skill:team:review", effect: "deny" },
          { action: "mcp.use", resource: "from-experimental", effect: "allow" },
          { action: "skill.use", resource: "*", effect: "deny" },
        ],
      },
      "test.json",
    );
    expect(parsed.invalid).toEqual([]);
    expect(parsed.statements).toEqual([
      { action: "mcp.use", resource: "legacy-server", effect: "deny" },
      { action: "mcp.use", resource: "from-experimental", effect: "deny" },
      { action: "skill.use", resource: "team:review", effect: "deny" },
      { action: "mcp.use", resource: "from-experimental", effect: "allow" },
      { action: "skill.use", resource: "*", effect: "deny" },
    ]);
  });

  test("invalid statements are reported and skipped", () => {
    const parsed = statementsFromConfig(
      {
        policies: [
          "nope",
          { action: "mcp.use", resource: "x", effect: "maybe" },
          { action: "mcp.use", resource: "ok", effect: "deny" },
        ],
      },
      "bad.json",
    );
    expect(parsed.invalid).toHaveLength(2);
    expect(parsed.invalid[0]!.source).toBe("bad.json");
    expect(parsed.invalid[0]!.message).toContain("policies[0]");
    expect(parsed.statements).toEqual([{ action: "mcp.use", resource: "ok", effect: "deny" }]);
  });

  test("last matching statement wins within one file", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["github", "other"]),
      policies: [
        { action: "mcp.use", resource: "*", effect: "deny" },
        { action: "mcp.use", resource: "github", effect: "allow" },
      ],
    });
    const set = collectPolicies(resolvePaths(sandboxPaths(sb)));
    expect(policyDecision(set, "mcp.use", "github")).toMatchObject({ effect: "allow" });
    expect(policyDecision(set, "mcp.use", "other")).toMatchObject({ effect: "deny" });
  });
});

describe("policy awareness in reports and doctor", () => {
  test("denies MCP servers and skills, reports diagnostics, and explains runtime absence", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["github", "other"]),
      policies: [
        { action: "mcp.use", resource: "*", effect: "deny" },
        { action: "mcp.use", resource: "github", effect: "allow" },
        { action: "skill.use", resource: "blocked-*", effect: "deny" },
      ],
    });
    sb.write("home/work/demo/.opencode/skills/blocked-one/SKILL.md", skillDoc("description: Blocked skill"));
    sb.write("home/work/demo/.opencode/skills/ok-one/SKILL.md", skillDoc("description: Allowed skill"));

    const report = buildReport({
      ...sandboxPaths(sb),
      runtime: {
        available: true,
        location: sb.projectDir,
        servers: [],
        skills: [],
        skillsLoaded: true,
      },
    });

    const github = report.mcp.find((server) => server.name === "github")!;
    expect(github.policy).toMatchObject({
      effect: "allow",
      rule: { action: "mcp.use", resource: "github", effect: "allow" },
    });
    const other = report.mcp.find((server) => server.name === "other")!;
    expect(other.policy).toMatchObject({
      effect: "deny",
      rule: { action: "mcp.use", resource: "*", effect: "deny" },
    });
    expect(other.policy!.source).toBe(sb.p("home/.config/opencode/opencode.json"));

    const blockedSkill = report.skills.find((skill) => skill.id === "blocked-one")!;
    expect(blockedSkill.policy).toMatchObject({ effect: "deny" });
    expect(blockedSkill.hiddenFromModel).toBe(true);
    const okSkill = report.skills.find((skill) => skill.id === "ok-one")!;
    expect(okSkill.policy).toBeUndefined();
    expect(okSkill.hiddenFromModel).toBe(false);

    const mcpDenied = report.diagnostics.filter((item) => item.code === "mcp.policy.denied");
    expect(mcpDenied).toHaveLength(1);
    expect(mcpDenied[0]!.level).toBe("warn");
    expect(mcpDenied[0]!.entity).toBe("other");
    expect(mcpDenied[0]!.message).toContain('mcp.use resource "*" → deny');
    expect(mcpDenied[0]!.message).toContain(sb.p("home/.config/opencode/opencode.json"));

    const skillDenied = report.diagnostics.filter((item) => item.code === "skill.policy.denied");
    expect(skillDenied).toHaveLength(1);
    expect(skillDenied[0]!.entity).toBe("blocked-one");
    expect(skillDenied[0]!.message).toContain('skill.use resource "blocked-*" → deny');

    // Policy-denied items are expected to be absent from the runtime list: no misleading warnings.
    const missingMcp = report.diagnostics.filter((item) => item.code === "mcp.runtime.missing");
    expect(missingMcp.map((item) => item.entity)).toEqual(["github"]);
    const missingSkills = report.diagnostics.filter((item) => item.code === "skill.runtime.missing");
    expect(missingSkills.map((item) => item.entity)).toEqual(["ok-one"]);
  });

  test("reports invalid policy statements", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["demo"]),
      policies: [{ action: "mcp.use", resource: "demo", effect: "nope" }],
    });
    const report = buildReport(sandboxPaths(sb));
    const invalid = report.diagnostics.filter((item) => item.code === "policy.invalid");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]!.level).toBe("warn");
    expect(invalid[0]!.message).toContain("policies[0]");
    expect(invalid[0]!.path).toBe(sb.p("home/.config/opencode/opencode.json"));
  });
});

describe("policy precedence", () => {
  test("global deny cannot be lifted by a project allow", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["x"]),
      policies: [{ action: "mcp.use", resource: "x", effect: "deny" }],
    });
    sb.write("home/work/demo/opencode.json", {
      policies: [{ action: "mcp.use", resource: "x", effect: "allow" }],
    });
    expect(buildReport(sandboxPaths(sb)).mcp[0]!.policy).toMatchObject({ effect: "deny" });
  });

  test("system deny outranks global allow; managed preferences outrank system", () => {
    const sb = sandbox();
    sb.write("system/opencode.json", {
      policies: [{ action: "mcp.use", resource: "sys", effect: "deny" }],
    });
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["sys", "managed"]),
      policies: [
        { action: "mcp.use", resource: "sys", effect: "allow" },
        { action: "mcp.use", resource: "managed", effect: "allow" },
      ],
    });
    let report = buildReport(sandboxPaths(sb));
    expect(report.mcp.find((server) => server.name === "sys")!.policy).toMatchObject({ effect: "deny" });
    expect(report.mcp.find((server) => server.name === "managed")!.policy).toMatchObject({ effect: "allow" });

    const plist = sb.write("managed.plist", {
      policies: [{ action: "mcp.use", resource: "managed", effect: "deny" }],
    });
    report = buildReport({ ...sandboxPaths(sb), managedPlist: plist });
    expect(report.mcp.find((server) => server.name === "managed")!.policy).toMatchObject({ effect: "deny" });
    expect(report.mcp.find((server) => server.name === "managed")!.policy!.source).toBe(plist);
  });

  test("direct project files outrank .opencode files, and outer directories outrank inner ones", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["direct-vs-dot", "outer-vs-inner"]),
    });
    sb.write("home/work/demo/opencode.json", {
      policies: [{ action: "mcp.use", resource: "direct-vs-dot", effect: "allow" }],
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      policies: [{ action: "mcp.use", resource: "direct-vs-dot", effect: "deny" }],
    });
    sb.write("home/work/opencode.json", {
      policies: [{ action: "mcp.use", resource: "outer-vs-inner", effect: "deny" }],
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      policies: [
        { action: "mcp.use", resource: "direct-vs-dot", effect: "deny" },
        { action: "mcp.use", resource: "outer-vs-inner", effect: "allow" },
      ],
    });

    const report = buildReport(sandboxPaths(sb));
    expect(report.mcp.find((server) => server.name === "direct-vs-dot")!.policy).toMatchObject({ effect: "allow" });
    expect(report.mcp.find((server) => server.name === "outer-vs-inner")!.policy).toMatchObject({ effect: "deny" });
  });
});

describe("policy awareness in TUI view models", () => {
  test("badges, rows and details show blocked-by-policy state", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      ...serverConfig(["blocked", "allowed"]),
      policies: [
        { action: "mcp.use", resource: "blocked", effect: "deny" },
        { action: "skill.use", resource: "blocked-skill", effect: "deny" },
      ],
    });
    sb.write("home/work/demo/.opencode/skills/blocked-skill/SKILL.md", skillDoc("description: Blocked skill"));
    sb.write("home/work/demo/.opencode/skills/fine-skill/SKILL.md", skillDoc("description: Fine skill"));
    const report = buildReport(sandboxPaths(sb));
    const fmt = (p: string) => p;

    const blocked = report.mcp.find((server) => server.name === "blocked")!;
    const allowed = report.mcp.find((server) => server.name === "allowed")!;
    expect(mcpBadge(blocked, true)).toEqual({ symbol: "⊘", label: "blocked by policy", tone: "error" });
    expect(mcpBadge(allowed, false)).toEqual({ symbol: "·", label: "unknown", tone: "muted" });

    const blockedDetail = mcpDetailLines(blocked, report, 60, fmt)
      .map((line) => line.text)
      .join("\n");
    expect(blockedDetail).toContain('policy deny: mcp.use "blocked"');
    expect(blockedDetail).not.toContain("mcp.policy.denied");

    const blockedSkill = report.skills.find((skill) => skill.id === "blocked-skill")!;
    const fineSkill = report.skills.find((skill) => skill.id === "fine-skill")!;
    expect(skillBadge(blockedSkill)).toEqual({ symbol: "⊘", label: "blocked by policy", tone: "error" });
    expect(skillBadge(fineSkill)).toEqual({ symbol: "✓", label: "advertised to model", tone: "success" });
    const rows = buildSkillRows(report, "");
    expect(rows.find((row) => row.title === "blocked-skill")!.meta).toContain("blocked by policy");
    const skillDetail = skillDetailLines(blockedSkill, report, 60, fmt)
      .map((line) => line.text)
      .join("\n");
    expect(skillDetail).toContain('policy deny: skill.use "blocked-skill"');
  });
});
