import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";

import { parseRuntimeCommands, parseRuntimePlugins, parseRuntimeProjects } from "../src/core/runtime.ts";
import { buildReport } from "../src/core/report.ts";
import type { RuntimeInfo } from "../src/core/types.ts";
import {
  buildCommandRows,
  buildPluginRows,
  buildProjectRows,
  commandBadge,
  commandDetailLines,
  filterCommands,
  filterPlugins,
  filterProjects,
  normalizeTab,
  pluginBadge,
  pluginDetailLines,
  projectBadge,
  projectDetailLines,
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

function runtime(sb: Sandbox, overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    available: true,
    location: sb.projectDir,
    servers: [],
    skills: [],
    skillsLoaded: true,
    ...overrides,
  };
}

describe("JSON-defined agents", () => {
  test("discovers config agents, merges over markdown agents and emits diagnostics", () => {
    const sb = sandbox();
    sb.write(
      "home/.config/opencode/agents/reviewer.md",
      "---\ndescription: Markdown reviewer\nmode: subagent\n---\nMarkdown prompt.\n",
    );
    sb.write("home/.config/opencode/opencode.json", {
      agents: {
        reviewer: {
          description: "Config reviewer",
          model: { providerID: "anthropic", model: "claude-sonnet-5-5", variant: "high" },
          steps: 6,
          permissions: [{ action: "read", resource: "*", effect: "allow" }],
        },
        planner: {
          description: "Plans work",
          mode: "primary",
          system: "Plan carefully.",
        },
        disabled: { description: "Disabled agent", disabled: true },
        broken: "not-an-object",
      },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      agents: {
        planner: { description: "Project planner", hidden: true },
      },
    });

    const report = buildReport(sandboxPaths(sb));
    const reviewer = report.agents.find((agent) => agent.id === "reviewer")!;
    expect(reviewer.origin).toBe("config");
    expect(reviewer.description).toBe("Config reviewer");
    expect(reviewer.mode).toBe("subagent"); // inherited from markdown merge
    expect(reviewer.model).toBe("anthropic/claude-sonnet-5-5#high");
    expect(reviewer.steps).toBe(6);
    expect(reviewer.body).toContain("Markdown prompt.");
    expect(reviewer.content).toContain('"description": "Config reviewer"');
    expect(reviewer.configPath).toBe(sb.p("home/.config/opencode/opencode.json"));
    expect(reviewer.permissions).toEqual([{ action: "read", resource: "*", effect: "allow" }]);
    expect(reviewer.shadowed).toEqual([
      { path: sb.p("home/.config/opencode/agents/reviewer.md"), scope: "global" },
    ]);

    const planner = report.agents.find((agent) => agent.id === "planner")!;
    expect(planner.origin).toBe("config");
    expect(planner.description).toBe("Project planner");
    expect(planner.hidden).toBe(true);
    expect(planner.body).toBe("Plan carefully.");
    expect(planner.scope).toBe("project");
    expect(planner.shadowed[0]!.path).toBe(sb.p("home/.config/opencode/opencode.json"));

    const disabled = report.agents.find((agent) => agent.id === "disabled")!;
    expect(disabled.disabled).toBe(true);

    const codes = report.diagnostics.map((item) => `${item.code}:${item.entity ?? ""}`);
    expect(codes).toContain("agent.config.invalid:broken");
    expect(codes).toContain("agent.shadowed:reviewer");
    expect(codes).toContain("agent.shadowed:planner");
    expect(codes).toContain("agent.disabled:disabled");
    expect(codes).toContain("agent.hidden:planner");

    // globalOnly ignores project config agents.
    const globalOnly = buildReport({ ...sandboxPaths(sb), globalOnly: true });
    expect(globalOnly.agents.find((agent) => agent.id === "planner")!.description).toBe("Plans work");
  });

  test("mode/ directory markdown agents are forced to primary", () => {
    const sb = sandbox();
    sb.write(
      "home/.config/opencode/mode/quick.md",
      "---\ndescription: Quick mode\nmode: subagent\n---\nBe quick.\n",
    );
    const report = buildReport(sandboxPaths(sb));
    const quick = report.agents.find((agent) => agent.id === "quick")!;
    expect(quick.mode).toBe("primary");
    expect(quick.origin).toBe("markdown");
  });
});

describe("plugins inventory", () => {
  test("merges runtime state with config declarations and local plugin discovery", () => {
    const sb = sandbox();
    const localPlugin = sb.write("home/.config/opencode/plugins/local-one.ts", "export default {};\n");
    sb.write("home/work/demo/.opencode/plugin/proj-dir/index.ts", "export default {};\n");
    sb.write("home/.config/opencode/opencode.json", {
      plugins: [
        "pkg-a",
        { package: "pkg-b", options: { token: "SECRET", retries: 2 } },
        "ghost",
        "-removed-pkg",
        123,
      ],
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      plugins: ["pkg-a"],
    });

    const live = runtime(sb, {
      pluginsLoaded: true,
      plugins: [
        { id: "opencode.core", source: { type: "builtin" }, features: { server: true, tui: true }, state: { status: "active" } },
        { id: "pkg-a", source: { type: "package", target: "pkg-a", version: "1.2.3" }, features: { server: true, rpc: true }, state: { status: "active" } },
        {
          id: "pkg-b",
          source: { type: "package", target: "pkg-b", version: "0.1.0" },
          features: { server: true },
          state: { status: "failed", error: "boom https://example.com/x?api_key=PLUGINSECRET" },
        },
        { source: { type: "local", path: localPlugin }, features: { server: true }, state: { status: "active" } },
      ],
    });

    const report = buildReport({ ...sandboxPaths(sb), runtime: live });
    const byId = new Map(report.plugins.map((plugin) => [plugin.id, plugin]));

    const core = byId.get("opencode.core")!;
    expect(core.state).toBe("active");
    expect(core.sourceType).toBe("builtin");
    expect(core.features).toEqual(["server", "tui"]);

    const pkgA = byId.get("pkg-a")!;
    expect(pkgA.state).toBe("active");
    expect(pkgA.version).toBe("1.2.3");
    expect(pkgA.configPath).toBe(sb.p("home/work/demo/.opencode/opencode.json"));
    expect(pkgA.scope).toBe("project");
    expect(pkgA.shadowed).toEqual([{ path: sb.p("home/.config/opencode/opencode.json"), scope: "global" }]);

    const pkgB = byId.get("pkg-b")!;
    expect(pkgB.state).toBe("failed");
    expect(pkgB.error).toContain("***");
    expect(pkgB.error).not.toContain("PLUGINSECRET");
    expect(pkgB.optionsKeys).toEqual(["token", "retries"]);
    expect(pkgB.configPath).toBe(sb.p("home/.config/opencode/opencode.json"));

    const local = byId.get(localPlugin)!;
    expect(local.state).toBe("active");
    expect(local.sourceType).toBe("local");

    const ghost = byId.get("ghost")!;
    expect(ghost.state).toBe("not loaded");
    expect(ghost.origin).toBe("config");

    const removed = byId.get("removed-pkg")!;
    expect(removed.state).toBe("removed");
    expect(removed.removed).toBe(true);

    const projectLocal = byId.get(sb.p("home/work/demo/.opencode/plugin/proj-dir"))!;
    expect(projectLocal.state).toBe("discovered");
    expect(projectLocal.scope).toBe("project");

    const codes = report.diagnostics.map((item) => `${item.code}:${item.entity ?? ""}`);
    expect(codes).toContain("plugin.failed:pkg-b");
    expect(codes).toContain("plugin.config.unloaded:ghost");
    expect(codes).toContain(`plugin.local.unloaded:${sb.p("home/work/demo/.opencode/plugin/proj-dir")}`);
    expect(codes).toContain("plugin.config.invalid:");
  });

  test("offline config plugins are configured, not flagged unloaded", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", { plugins: ["pkg-a"] });
    const report = buildReport(sandboxPaths(sb));
    expect(report.plugins).toHaveLength(1);
    expect(report.plugins[0]).toMatchObject({ id: "pkg-a", state: "configured", origin: "config" });
    expect(report.diagnostics.some((item) => item.code.startsWith("plugin."))).toBe(false);
  });
});

describe("commands inventory", () => {
  test("merges markdown, config and runtime commands with precedence", () => {
    const sb = sandbox();
    sb.write(
      "home/.config/opencode/command/release.md",
      "---\ndescription: Release from markdown\n---\n\nRelease $ARGUMENTS\n",
    );
    sb.write(
      "home/work/demo/.opencode/commands/deploy.md",
      "---\ndescription: Deploy markdown\nagent: build\n---\n\nDeploy markdown body\n",
    );
    sb.write("home/.config/opencode/opencode.json", {
      commands: {
        deploy: { template: "global deploy", description: "Global deploy" },
        bad: { description: "missing template" },
      },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      commands: {
        deploy: { template: "project deploy $ARGUMENTS", description: "Project deploy", agent: "build", subagent: true },
      },
    });

    const live = runtime(sb, {
      commandsLoaded: true,
      commands: [
        { name: "deploy", description: "Runtime deploy" },
        { name: "builtin", description: "Built-in command" },
      ],
    });
    const report = buildReport({ ...sandboxPaths(sb), runtime: live });
    const byName = new Map(report.commands.map((command) => [command.name, command]));

    const deploy = byName.get("deploy")!;
    expect(deploy.origin).toBe("config");
    expect(deploy.scope).toBe("project");
    expect(deploy.template).toBe("project deploy $ARGUMENTS");
    expect(deploy.description).toBe("Project deploy");
    expect(deploy.agent).toBe("build");
    expect(deploy.subagent).toBe(true);
    expect(deploy.runtimeLoaded).toBe(true);
    expect(deploy.shadowed.map((item) => item.path)).toEqual([
      sb.p("home/work/demo/.opencode/commands/deploy.md"),
      sb.p("home/.config/opencode/opencode.json"),
    ]);

    const release = byName.get("release")!;
    expect(release.origin).toBe("markdown");
    expect(release.template).toBe("Release $ARGUMENTS");
    expect(release.runtimeLoaded).toBe(false);
    expect(release.content).toContain("description: Release from markdown");

    const builtin = byName.get("builtin")!;
    expect(builtin.origin).toBe("runtime");
    expect(builtin.runtimeLoaded).toBe(true);

    const codes = report.diagnostics.map((item) => `${item.code}:${item.entity ?? ""}`);
    expect(codes).toContain("command.shadowed:deploy");
    expect(codes).toContain("command.runtime.missing:release");
    expect(codes).toContain("command.config.invalid:bad");

    // Offline: no runtime.missing warnings.
    const offline = buildReport(sandboxPaths(sb));
    expect(offline.diagnostics.some((item) => item.code === "command.runtime.missing")).toBe(false);
    expect(offline.commands.find((command) => command.name === "deploy")!.runtimeLoaded).toBe(false);
  });
});

describe("cross-project view", () => {
  test("reports project overrides, additions, duplicates and filters inherited ancestor files", () => {
    const sb = sandbox();
    const demoDir = sb.projectDir;
    const otherDir = sb.p("home/work/other");
    sb.write("home/work/other/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "other"] } } },
    });
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          shared: { type: "local", command: ["echo", "global"] },
          "global-only": { type: "local", command: ["echo", "global-only"] },
        },
      },
    });
    sb.write("home/.config/opencode/skills/shared-skill/SKILL.md", skillDoc("description: Global shared skill"));
    sb.write("home/.config/opencode/agents/reviewer.md", "---\ndescription: Global reviewer\n---\nGlobal prompt\n");

    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: {
        servers: {
          shared: { type: "remote", url: "https://demo.example.com/mcp" },
          "demo-only": { type: "local", command: ["echo", "demo"] },
        },
      },
    });
    sb.write("home/work/demo/.opencode/skills/shared-skill/SKILL.md", skillDoc("description: Demo shared skill"));
    sb.write("home/work/demo/.opencode/skills/demo-skill/SKILL.md", skillDoc("description: Demo only skill"));
    sb.write("home/work/demo/.opencode/agents/reviewer.md", "---\ndescription: Demo reviewer\n---\nDemo prompt\n");

    // Inherited ancestor skill outside the project directory should not count as this project's own definition.
    sb.write("home/work/.opencode/skills/ancestor-skill/SKILL.md", skillDoc("description: Ancestor skill"));

    const live = runtime(sb, {
      projects: [
        { directory: demoDir },
        { directory: otherDir },
      ],
    });
    const report = buildReport({ ...sandboxPaths(sb), runtime: live });
    const view = report.crossProject;

    expect(view.global.mcp).toEqual(["global-only", "shared"]);
    expect(view.global.skills).toEqual(["shared-skill"]);
    expect(view.global.agents).toEqual(["reviewer"]);

    const demo = view.projects.find((project) => project.directory === demoDir)!;
    expect(demo.isCurrent).toBe(true);
    expect(demo.layers.map((layer) => layer.path)).toEqual([sb.p("home/work/demo/.opencode/opencode.json")]);

    expect(demo.overrides.map((item) => `${item.kind}:${item.name}`)).toEqual([
      "agent:reviewer",
      "mcp:shared",
      "skill:shared-skill",
    ]);
    const mcpOverride = demo.overrides.find((item) => item.kind === "mcp")!;
    expect(mcpOverride.winner.path).toBe(sb.p("home/work/demo/.opencode/opencode.json"));
    expect(mcpOverride.overridden.map((item) => item.path)).toContain(sb.p("home/.config/opencode/opencode.json"));

    expect(demo.additions.map((item) => `${item.kind}:${item.name}`)).toEqual([
      "mcp:demo-only",
      "skill:demo-skill",
    ]);
    expect(demo.additions.some((item) => item.name === "ancestor-skill")).toBe(false);

    const sharedDup = view.duplicates.find((item) => item.kind === "mcp" && item.name === "shared")!;
    expect(sharedDup.locations.map((item) => item.project).sort()).toEqual([undefined, demoDir, otherDir].sort());
    const skillDup = view.duplicates.find((item) => item.kind === "skill" && item.name === "shared-skill")!;
    expect(skillDup.locations).toHaveLength(2);
    expect(demo.duplicates.some((item) => item.kind === "mcp" && item.name === "shared")).toBe(true);

    const other = view.projects.find((project) => project.directory === otherDir)!;
    expect(other.overrides.map((item) => `${item.kind}:${item.name}`)).toEqual(["mcp:shared"]);
    expect(other.layers.map((layer) => layer.path)).toEqual([sb.p("home/work/other/.opencode/opencode.json")]);
  });
});

describe("runtime parsers for plugins, commands and projects", () => {
  test("parse and sanitize runtime payloads", () => {
    expect(
      parseRuntimeCommands({
        data: [{ name: "deploy", description: "Deploy" }, { name: "bare" }, { description: "no name" }],
      }),
    ).toEqual([{ name: "deploy", description: "Deploy" }, { name: "bare" }]);

    const plugins = parseRuntimePlugins({
      data: [
        {
          id: "p1",
          source: { type: "package", target: "pkg", version: "1.0.0" },
          features: { server: true, tui: false, rpc: true },
          state: { status: "failed", error: "failed at https://x.test/?token=SECRET", ref: "r1" },
        },
        { source: { type: "builtin" }, state: { status: "active" } },
        { bad: true },
      ],
    });
    expect(plugins).toHaveLength(2);
    expect(plugins[0]).toMatchObject({
      id: "p1",
      source: { type: "package", target: "pkg", version: "1.0.0" },
      features: { server: true, rpc: true },
      state: { status: "failed", ref: "r1" },
    });
    expect(plugins[0]!.state.error).toContain("***");
    expect(plugins[0]!.state.error).not.toContain("SECRET");

    expect(
      parseRuntimeProjects([
        { id: "1", canonical: "/tmp/a" },
        { id: "2", canonical: "/tmp/b", name: "B" },
        { canonical: 42 },
      ]),
    ).toEqual([{ directory: "/tmp/a" }, { directory: "/tmp/b", name: "B" }]);
    expect(parseRuntimeProjects({ data: [{ directory: "/tmp/c" }] })).toEqual([{ directory: "/tmp/c" }]);
  });
});

describe("views for plugins, commands and projects", () => {
  function fixture() {
    const sb = sandbox();
    const localPlugin = sb.write("home/.config/opencode/plugins/local-one.ts", "export default {};\n");
    sb.write("home/.config/opencode/opencode.json", {
      agents: { planner: { description: "Plans work", system: "Plan." } },
      commands: { deploy: { template: "deploy $ARGUMENTS", description: "Deploy app", agent: "build" } },
      plugins: ["pkg-a", "ghost"],
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://demo.example/mcp" }, local: { type: "local", command: ["echo", "x"] } } },
    });
    const live = runtime(sb, {
      pluginsLoaded: true,
      commandsLoaded: true,
      projects: [{ directory: sb.projectDir }],
      plugins: [
        { id: "pkg-a", source: { type: "package", target: "pkg-a", version: "1.0.0" }, features: { server: true }, state: { status: "active" } },
        { source: { type: "local", path: localPlugin }, features: { server: true }, state: { status: "active" } },
        { id: "broken-plugin", source: { type: "package", target: "broken" }, state: { status: "failed", error: "load failed" } },
      ],
      commands: [{ name: "deploy", description: "Runtime deploy" }, { name: "builtin", description: "Built-in" }],
    });
    return { sb, report: buildReport({ ...sandboxPaths(sb), runtime: live }) };
  }

  test("normalizeTab accepts all tabs", () => {
    for (const tab of ["mcp", "skills", "agents", "plugins", "commands", "projects", "doctor"]) {
      expect(normalizeTab(tab)).toBe(tab as never);
    }
    expect(normalizeTab("nope")).toBe("mcp");
  });

  test("plugin rows, badges, filters and detail lines", () => {
    const { report } = fixture();
    const rows = buildPluginRows(report, "");
    expect(rows.some((row) => row.title === "pkg-a" && row.meta.includes("server"))).toBe(true);
    expect(pluginBadge(report.plugins.find((item) => item.id === "pkg-a")!)).toEqual({ symbol: "✓", label: "active", tone: "success" });
    expect(pluginBadge(report.plugins.find((item) => item.id === "broken-plugin")!)).toEqual({ symbol: "✗", label: "failed", tone: "error" });
    expect(pluginBadge(report.plugins.find((item) => item.id === "ghost")!)).toEqual({ symbol: "!", label: "not loaded", tone: "warning" });
    expect(filterPlugins(report.plugins, "LOCAL-ONE").map((item) => item.id).join("")).toContain("local-one");
    expect(filterPlugins(report.plugins, "ghost").map((item) => item.id)).toEqual(["ghost"]);

    const broken = report.plugins.find((item) => item.id === "broken-plugin")!;
    const text = pluginDetailLines(broken, report, 60, (p) => p).map((line) => line.text).join("\n");
    expect(text).toContain("failed");
    expect(text).toContain("load failed");
    expect(text).toContain("plugin.failed");
    const ghostText = pluginDetailLines(report.plugins.find((item) => item.id === "ghost")!, report, 60, (p) => p)
      .map((line) => line.text)
      .join("\n");
    expect(ghostText).toContain("plugin.config.unloaded");
  });

  test("command rows, badges, filters and detail lines", () => {
    const { report } = fixture();
    const rows = buildCommandRows(report, "");
    const deploy = rows.find((row) => row.title === "deploy")!;
    expect(deploy.meta).toContain("config");
    expect(deploy.badge).toEqual({ symbol: "✓", label: "loaded", tone: "success" });
    const builtin = rows.find((row) => row.title === "builtin")!;
    expect(builtin.badge).toEqual({ symbol: "✓", label: "runtime", tone: "success" });
    expect(commandBadge(report.commands.find((item) => item.name === "deploy")!, false).label).toBe("loaded");
    expect(filterCommands(report.commands, "BUILT-IN").map((item) => item.name)).toEqual(["builtin"]);
    expect(filterCommands(report.commands, "deploy $ARGUMENTS").map((item) => item.name)).toEqual(["deploy"]);

    const deployCommand = report.commands.find((item) => item.name === "deploy")!;
    const lines = commandDetailLines(deployCommand, report, 60, (p) => p);
    const text = lines.map((line) => line.text).join("\n");
    expect(text).toContain("Deploy app");
    expect(text).toContain("agent build");
    expect(text).toContain("template");
    expect(text).toContain("deploy $ARGUMENTS");
    expect(lines.every((line) => line.text.length <= 60)).toBe(true);

    const builtinText = commandDetailLines(report.commands.find((item) => item.name === "builtin")!, report, 60, (p) => p)
      .map((line) => line.text)
      .join("\n");
    expect(builtinText).toContain("built-in / runtime command");
  });

  test("project rows, badges, filters and detail lines", () => {
    const { report } = fixture();
    const rows = buildProjectRows(report, "", (p) => p);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toContain("1 overrides");
    expect(rows[0]!.meta).toContain("1 additions");
    expect(projectBadge(rows[0]!.project)).toEqual({ symbol: "●", label: "current", tone: "info" });
    expect(filterProjects(report.crossProject.projects, "shared").length).toBe(1);
    expect(filterProjects(report.crossProject.projects, "zzz")).toEqual([]);

    const project = report.crossProject.projects[0]!;
    const lines = projectDetailLines(project, report, 70, (p) => p);
    const text = lines.map((line) => line.text).join("\n");
    expect(text).toContain("overrides global (1)");
    expect(text).toContain("mcp shared");
    expect(text).toContain("project additions (1)");
    expect(text).toContain("mcp local");
    expect(text).toContain("duplicates (1)");
    expect(text).toContain("global baseline");
    expect(lines.every((line) => line.text.length <= 70)).toBe(true);
  });
});

describe("CLI topics for plugins, commands and projects", () => {
  function fixture() {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
      commands: { deploy: { template: "deploy $ARGUMENTS", description: "Deploy app" } },
      plugins: ["pkg-a"],
      agents: { planner: { description: "Plans work", system: "Plan." } },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://demo.example/mcp" } } },
    });
    return sb;
  }

  test("list topics and aliases work in JSON and human output", () => {
    const sb = fixture();

    const plugins = runCli(sb, ["list", "plugins", "--json", "--offline"]);
    expect(plugins.code).toBe(0);
    const pluginsData = JSON.parse(plugins.stdout);
    expect(pluginsData.plugins).toHaveLength(1);
    expect(pluginsData.plugins[0]).toMatchObject({ id: "pkg-a", state: "configured", origin: "config" });
    expect(pluginsData.mcp).toBeUndefined();
    const pluginsHuman = runCli(sb, ["plugins", "--offline", "--no-color"]);
    expect(pluginsHuman.stdout).toContain("Plugins (1)");
    expect(pluginsHuman.stdout).toContain("pkg-a");

    const commands = JSON.parse(runCli(sb, ["list", "commands", "--json", "--offline"]).stdout);
    expect(commands.commands.map((item: { name: string }) => item.name)).toEqual(["deploy"]);
    expect(commands.commands[0].origin).toBe("config");
    const commandsHuman = runCli(sb, ["commands", "--offline", "--no-color"]);
    expect(commandsHuman.stdout).toContain("Commands (1)");
    expect(commandsHuman.stdout).toContain("Deploy app");

    const projects = runCli(sb, ["list", "projects", "--json", "--offline"]);
    expect(projects.code).toBe(0);
    const projectData = JSON.parse(projects.stdout);
    expect(projectData.global.mcp).toEqual(["shared"]);
    expect(projectData.projects).toHaveLength(1);
    expect(projectData.projects[0].isCurrent).toBe(true);
    expect(projectData.projects[0].overrides.map((item: { name: string }) => item.name)).toEqual(["shared"]);
    expect(projectData.duplicates.map((item: { name: string }) => item.name)).toEqual(["shared"]);
    const projectsHuman = runCli(sb, ["projects", "--offline", "--no-color"]);
    expect(projectsHuman.stdout).toContain("Projects (1)");
    expect(projectsHuman.stdout).toContain("overrides global");
    expect(projectsHuman.stdout).toContain("Cross-project duplicates");

    const agents = JSON.parse(runCli(sb, ["list", "agents", "--json", "--offline"]).stdout);
    expect(agents.agents[0]).toMatchObject({ id: "planner", origin: "config", body: "Plan." });

    const all = JSON.parse(runCli(sb, ["list", "--json", "--offline"]).stdout);
    expect(all.agents).toHaveLength(1);
    expect(all.plugins).toHaveLength(1);
    expect(all.commands).toHaveLength(1);
    expect(all.projects).toHaveLength(1);
    expect(all.duplicates).toHaveLength(1);
  });

  test("help and usage mention the new topics", () => {
    const sb = fixture();
    const help = runCli(sb, ["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("loadout plugins");
    expect(help.stdout).toContain("loadout commands");
    expect(help.stdout).toContain("loadout projects");
    expect(help.stdout).toContain("all|mcp|skills|agents|plugins|commands|projects");

    const extra = runCli(sb, ["projects", "extra"]);
    expect(extra.code).toBe(2);
    expect(extra.stderr).toContain("unexpected argument");
    const badOption = runCli(sb, ["plugins", "--url", "https://example.com/mcp"]);
    expect(badOption.code).toBe(2);
    expect(badOption.stderr).toContain("not valid here");
  });
});
