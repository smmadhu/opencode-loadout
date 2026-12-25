import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";

import { buildReport } from "../src/core/report.ts";
import {
  agentBadge,
  agentDetailLines,
  buildAgentRows,
  filterAgents,
  filterDiagnostics,
  filterSkills,
  skillDetailLines,
} from "../src/tui/view.ts";
import { createSandbox, sandboxPaths, skillDoc, type Sandbox } from "./helpers.ts";

const cliPath = path.resolve(import.meta.dir, "../src/cli/index.ts");
const sandboxes: Sandbox[] = [];
function sandbox(): Sandbox {
  const sb = createSandbox();
  sandboxes.push(sb);
  return sb;
}
afterEach(() => {
  while (sandboxes.length > 0) sandboxes.pop()!.cleanup();
});

function fixture() {
  const sb = sandbox();
  sb.write(
    "home/.config/opencode/agents/reviewer.md",
    `---
description: Reviews changes
mode: subagent
model: anthropic/claude-sonnet-5-5#high
steps: 8
color: "#ff6b6b"
hidden: true
---
Global reviewer prompt.
`,
  );
  sb.write(
    "home/.config/opencode/agents/team/explainer.md",
    `---
description: Explains code
mode: all
---
Explain things clearly.
`,
  );
  sb.write(
    "home/work/demo/.opencode/agents/reviewer.md",
    `---
description: Project reviewer
mode: subagent
---
Project reviewer prompt.
`,
  );
  sb.write(
    "home/work/demo/.opencode/agents/named.md",
    `---
name: custom/agent
description: Named override
mode: primary
---
Named prompt.
`,
  );
  sb.write("home/work/demo/.opencode/agents/broken.md", "---\ndescription: Broken\nno closing\n");
  sb.write(
    "home/work/demo/.opencode/agents/disabled.md",
    `---
description: Disabled agent
mode: weird
disabled: true
---
Disabled prompt.
`,
  );
  sb.write("home/work/demo/.opencode/agents/.hidden/secret.md", "---\ndescription: Hidden dir\n---\n");
  sb.write("home/work/demo/.opencode/agents/notes.txt", "not markdown");
  sb.write(
    "home/work/demo/.opencode/skills/demo-skill/SKILL.md",
    skillDoc("description: Demo skill", "# Demo\n\nSkill body text here.\n"),
  );
  return { sb, report: buildReport(sandboxPaths(sb)) };
}

describe("agent markdown discovery", () => {
  test("discovers global, nested, project and name-overridden agents", () => {
    const { sb, report } = fixture();
    expect(report.agents.map((agent) => agent.id)).toEqual([
      "broken",
      "custom/agent",
      "disabled",
      "reviewer",
      "team/explainer",
    ]);

    const reviewer = report.agents.find((agent) => agent.id === "reviewer")!;
    expect(reviewer.description).toBe("Project reviewer");
    expect(reviewer.mode).toBe("subagent");
    expect(reviewer.scope).toBe("project");
    expect(reviewer.path).toBe(sb.p("home/work/demo/.opencode/agents/reviewer.md"));
    expect(reviewer.body).toContain("Project reviewer prompt.");
    expect(reviewer.content).toContain("description: Project reviewer");
    expect(reviewer.shadowed).toEqual([
      { path: sb.p("home/.config/opencode/agents/reviewer.md"), scope: "global" },
    ]);

    const explainer = report.agents.find((agent) => agent.id === "team/explainer")!;
    expect(explainer.pathId).toBe("team/explainer");
    expect(explainer.mode).toBe("all");
    expect(explainer.scope).toBe("global");
    expect(explainer.body).toContain("Explain things clearly.");

    const named = report.agents.find((agent) => agent.id === "custom/agent")!;
    expect(named.name).toBe("custom/agent");
    expect(named.pathId).toBe("named");
    expect(named.description).toBe("Named override");
  });

  test("parses metadata and emits diagnostics", () => {
    const { report } = fixture();
    const disabled = report.agents.find((agent) => agent.id === "disabled")!;
    expect(disabled.disabled).toBe(true);
    expect(disabled.mode).toBe("weird");
    expect(disabled.description).toBe("Disabled agent");

    const codes = (entity: string) =>
      report.diagnostics.filter((item) => item.entity === entity).map((item) => item.code);
    expect(codes("reviewer")).toContain("agent.shadowed");
    expect(codes("broken")).toEqual(
      expect.arrayContaining(["agent.frontmatter.invalid", "agent.description.missing"]),
    );
    expect(codes("disabled")).toEqual(expect.arrayContaining(["agent.mode.invalid", "agent.disabled"]));

    const hidden = report.diagnostics.find((item) => item.code === "agent.hidden");
    expect(hidden).toBeUndefined(); // hidden global reviewer was shadowed by project copy
  });

  test("globalOnly excludes project agents", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/agents/global-one.md", "---\ndescription: Global\n---\nBody\n");
    sb.write("home/work/demo/.opencode/agents/project-one.md", "---\ndescription: Project\n---\nBody\n");
    const report = buildReport({ ...sandboxPaths(sb), globalOnly: true });
    expect(report.agents.map((agent) => agent.id)).toEqual(["global-one"]);
  });

  test("includes full skill markdown content in the report", () => {
    const { report } = fixture();
    const skill = report.skills.find((item) => item.id === "demo-skill")!;
    expect(skill.content).toContain("description: Demo skill");
    expect(skill.content).toContain("Skill body text here.");
  });
});

describe("agents and markdown in the TUI view model", () => {
  test("agent rows, badges and filtering", () => {
    const { report } = fixture();
    const rows = buildAgentRows(report, "");
    const named = rows.find((row) => row.title === "custom/agent")!;
    expect(named.meta).toContain("primary");
    expect(named.meta).toContain("name override");
    expect(named.badge.label).toBe("primary");

    const disabled = rows.find((row) => row.title === "disabled")!;
    expect(disabled.meta).toContain("disabled");
    expect(agentBadge(disabled.agent)).toEqual({ symbol: "⊘", label: "disabled", tone: "error" });

    const hiddenAgent = { ...named.agent, hidden: true };
    expect(agentBadge(hiddenAgent)).toEqual({ symbol: "○", label: "hidden", tone: "muted" });

    expect(filterAgents(report.agents, "explains code").map((agent) => agent.id)).toEqual(["team/explainer"]);
    expect(filterAgents(report.agents, "PROJECT REVIEWER").map((agent) => agent.id)).toEqual(["reviewer"]);
    expect(buildAgentRows(report, "nothing-matches")).toEqual([]);
  });

  test("agent detail shows metadata and full markdown content", () => {
    const { report } = fixture();
    const reviewer = report.agents.find((agent) => agent.id === "reviewer")!;
    const lines = agentDetailLines(reviewer, report, 60, (p) => p);
    const text = lines.map((line) => line.text).join("\n");
    expect(lines[0]).toEqual({ text: "reviewer", tone: "base", bold: true });
    expect(text).toContain("Project reviewer");
    expect(text).toContain("◆ subagent");
    expect(text).toContain("shadows 1 lower-precedence definition");
    expect(text).toContain("agent markdown");
    expect(text).toContain("description: Project reviewer");
    expect(text).toContain("Project reviewer prompt.");
    expect(lines.every((line) => line.text.length <= 60)).toBe(true);

    const named = report.agents.find((agent) => agent.id === "custom/agent")!;
    const namedText = agentDetailLines(named, report, 60, (p) => p)
      .map((line) => line.text)
      .join("\n");
    expect(namedText).toContain("file id: named");
    expect(namedText).toContain("Named prompt.");
  });

  test("skill detail includes raw SKILL.md content and search matches content", () => {
    const { report } = fixture();
    const skill = report.skills.find((item) => item.id === "demo-skill")!;
    const text = skillDetailLines(skill, report, 60, (p) => p)
      .map((line) => line.text)
      .join("\n");
    expect(text).toContain("SKILL.md");
    expect(text).toContain("description: Demo skill");
    expect(text).toContain("Skill body text here.");
    expect(filterSkills(report.skills, "body text").map((item) => item.id)).toEqual(["demo-skill"]);
  });

  test("diagnostics can be filtered by code, message, entity and level", () => {
    const { report } = fixture();
    expect(filterDiagnostics(report.diagnostics, "agent.shadowed").every((item) => item.code === "agent.shadowed")).toBe(
      true,
    );
    expect(filterDiagnostics(report.diagnostics, "warn").every((item) => item.level === "warn")).toBe(true);
    expect(filterDiagnostics(report.diagnostics, "broken").every((item) => item.entity === "broken")).toBe(true);
    expect(filterDiagnostics(report.diagnostics, "zzz-no-match")).toEqual([]);
  });
});

describe("CLI agents listing", () => {
  function runCli(sb: Sandbox, args: string[]) {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: sb.homeDir,
      XDG_CONFIG_HOME: path.join(sb.homeDir, ".config"),
      LOADOUT_SYSTEM_CONFIG_DIR: sb.systemConfigDir,
      NO_COLOR: "1",
    };
    const result = Bun.spawnSync({
      cmd: [process.execPath, cliPath, "--project", sb.projectDir, ...args],
      cwd: sb.projectDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }

  test("list agents works in human and JSON output", () => {
    const { sb } = fixture();
    const json = runCli(sb, ["list", "agents", "--json", "--offline"]);
    expect(json.code).toBe(0);
    const data = JSON.parse(json.stdout);
    expect(data.agents.map((agent: { id: string }) => agent.id)).toEqual([
      "broken",
      "custom/agent",
      "disabled",
      "reviewer",
      "team/explainer",
    ]);
    expect(data.mcp).toBeUndefined();
    expect(data.skills).toBeUndefined();

    const human = runCli(sb, ["list", "agents", "--offline", "--no-color"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("Agents (5)");
    expect(human.stdout).toContain("reviewer");
    expect(human.stdout).toContain("Project reviewer");
    expect(human.stdout).not.toContain("MCP servers (");

    const all = JSON.parse(runCli(sb, ["list", "--json", "--offline"]).stdout);
    expect(all.agents).toHaveLength(5);
    expect(all.mcp).toHaveLength(0);
    expect(all.skills).toHaveLength(1);
  });
});
