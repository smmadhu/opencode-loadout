import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { listBackups, restoreBackup } from "../src/core/backups.ts";
import {
  addAgent,
  addCommand,
  editAgent,
  editCommand,
  removeAgent,
  removeCommand,
} from "../src/core/edit.ts";
import { buildReport } from "../src/core/report.ts";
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

describe("agent add/edit/remove", () => {
  test("adds markdown agents in project and global scope with dry-run", () => {
    const sb = sandbox();
    const projectFile = sb.p("home/work/demo/.opencode/agents/team/reviewer.md");

    const dry = addAgent({
      ...sandboxPaths(sb),
      id: "team/reviewer",
      scope: "project",
      description: "Reviews changes",
      mode: "subagent",
      model: "anthropic/claude-sonnet-5-5",
      dryRun: true,
    });
    expect(dry.summary).toContain("Would add agent");
    expect(dry.changes[0]!.diff.join("\n")).toContain("description: Reviews changes");
    expect(fs.existsSync(projectFile)).toBe(false);

    const added = addAgent({
      ...sandboxPaths(sb),
      id: "team/reviewer",
      scope: "project",
      description: "Reviews changes",
      mode: "subagent",
      model: "anthropic/claude-sonnet-5-5",
      body: "Review carefully.",
    });
    expect(added.summary).toContain('Added agent "team/reviewer"');
    expect(fs.existsSync(projectFile)).toBe(true);
    const content = fs.readFileSync(projectFile, "utf8");
    expect(content).toContain("description: Reviews changes");
    expect(content).toContain("mode: subagent");
    expect(content).toContain("model: anthropic/claude-sonnet-5-5");
    expect(content).toContain("Review carefully.");

    const report = buildReport(sandboxPaths(sb));
    const agent = report.agents.find((item) => item.id === "team/reviewer")!;
    expect(agent.origin).toBe("markdown");
    expect(agent.mode).toBe("subagent");
    expect(agent.description).toBe("Reviews changes");
    expect(agent.body.trim()).toBe("Review carefully.");

    const global = addAgent({
      ...sandboxPaths(sb),
      id: "planner",
      scope: "global",
      description: "Plans work",
    });
    expect(global.summary).toContain('Added agent "planner"');
    expect(fs.existsSync(sb.p("home/.config/opencode/agents/planner.md"))).toBe(true);
    expect(buildReport(sandboxPaths(sb)).agents.find((item) => item.id === "planner")!.mode).toBe("primary");
  });

  test("rejects duplicate agents and invalid inputs", () => {
    const sb = sandbox();
    addAgent({ ...sandboxPaths(sb), id: "reviewer", scope: "project", description: "One" });
    expect(() =>
      addAgent({ ...sandboxPaths(sb), id: "reviewer", scope: "global", description: "Dup" }),
    ).toThrow(/already exists/);
    expect(() =>
      addAgent({ ...sandboxPaths(sb), id: "../escape", scope: "project", description: "Bad" }),
    ).toThrow(/Invalid agent ID/);
    expect(() =>
      addAgent({ ...sandboxPaths(sb), id: "bad-mode", scope: "project", description: "Bad", mode: "nope" }),
    ).toThrow(/Invalid agent mode/);
    expect(() =>
      addAgent({ ...sandboxPaths(sb), id: "no-desc", scope: "project", description: "   " }),
    ).toThrow(/description is required/);
  });

  test("edits markdown agent fields, preserves body, records undoable backup", () => {
    const sb = sandbox();
    const file = sb.write(
      "home/work/demo/.opencode/agents/reviewer.md",
      "---\ndescription: Old description\nmode: subagent\n---\n\nKeep this body.\n",
    );
    const original = fs.readFileSync(file, "utf8");

    const edited = editAgent({
      ...sandboxPaths(sb),
      id: "reviewer",
      description: "New description",
      mode: "all",
      model: "anthropic/claude-sonnet-5-5",
      hidden: true,
      disabled: true,
    });
    expect(edited.summary).toContain("Updated agent");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("description: New description");
    expect(text).toContain("mode: all");
    expect(text).toContain("model: anthropic/claude-sonnet-5-5");
    expect(text).toContain("hidden: true");
    expect(text).toContain("disabled: true");
    expect(text).toContain("Keep this body.");

    const entries = listBackups(sandboxPaths(sb));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "agent-file", target: file, label: "agent:reviewer" });
    restoreBackup({ ...sandboxPaths(sb), id: entries[0]!.id });
    expect(fs.readFileSync(file, "utf8")).toBe(original);

    // Empty description/model remove the fields; dry-run does not write.
    const beforeDry = fs.readFileSync(file, "utf8");
    const dry = editAgent({ ...sandboxPaths(sb), id: "reviewer", description: "", dryRun: true });
    expect(dry.summary).toContain("Would update agent");
    expect(dry.warnings.some((warning) => warning.includes("no description"))).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(beforeDry);

    editAgent({ ...sandboxPaths(sb), id: "reviewer", description: "", model: "" });
    const cleared = fs.readFileSync(file, "utf8");
    expect(cleared).not.toContain("description:");
    expect(cleared).not.toContain("model:");
    expect(cleared).toContain("mode: subagent");
    expect(cleared).toContain("Keep this body.");
  });

  test("edits and removes JSON-config agents", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      agents: {
        planner: { description: "Old planner", mode: "primary", system: "Plan." },
      },
    });
    const configFile = sb.p("home/.config/opencode/opencode.json");

    const edited = editAgent({
      ...sandboxPaths(sb),
      id: "planner",
      description: "New planner",
      mode: "subagent",
      model: "anthropic/claude-sonnet-5-5",
      hidden: true,
    });
    expect(edited.summary).toContain("Updated agent");
    const data = JSON.parse(fs.readFileSync(configFile, "utf8"));
    expect(data.agents.planner).toMatchObject({
      description: "New planner",
      mode: "subagent",
      model: "anthropic/claude-sonnet-5-5",
      hidden: true,
      system: "Plan.",
    });
    expect(listBackups(sandboxPaths(sb))[0]).toMatchObject({ kind: "config", label: "agent:planner" });

    const removed = removeAgent({ ...sandboxPaths(sb), id: "planner" });
    expect(removed.summary).toContain("Removed agent");
    expect(JSON.parse(fs.readFileSync(configFile, "utf8")).agents).toEqual({});
  });

  test("removes markdown agents and restores them from backup", () => {
    const sb = sandbox();
    const file = sb.write(
      "home/work/demo/.opencode/agents/reviewer.md",
      "---\ndescription: Reviewer\n---\n\nReview prompt.\n",
    );
    const original = fs.readFileSync(file, "utf8");
    const dry = removeAgent({ ...sandboxPaths(sb), id: "reviewer", dryRun: true });
    expect(dry.summary).toContain("Would remove agent");
    expect(fs.existsSync(file)).toBe(true);

    const removed = removeAgent({ ...sandboxPaths(sb), id: "reviewer" });
    expect(removed.summary).toContain("Removed agent");
    expect(fs.existsSync(file)).toBe(false);
    const entry = listBackups(sandboxPaths(sb))[0]!;
    expect(entry.kind).toBe("agent-file");

    restoreBackup({ ...sandboxPaths(sb), id: entry.id });
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
});

describe("command add/edit/remove", () => {
  test("adds config commands in project and global scope with validation", () => {
    const sb = sandbox();
    const projectConfig = sb.p("home/work/demo/.opencode/opencode.json");

    const dry = addCommand({
      ...sandboxPaths(sb),
      name: "deploy",
      scope: "project",
      template: "Deploy $ARGUMENTS",
      description: "Deploy app",
      dryRun: true,
    });
    expect(dry.summary).toContain('Added command "deploy"');
    expect(dry.changes[0]!.diff.join("\n")).toContain("Deploy $ARGUMENTS");
    expect(fs.existsSync(projectConfig)).toBe(false);

    const added = addCommand({
      ...sandboxPaths(sb),
      name: "deploy",
      scope: "project",
      template: "Deploy $ARGUMENTS",
      description: "Deploy app",
      agent: "build",
      model: "anthropic/claude-sonnet-5-5",
    });
    expect(added.summary).toContain('Added command "deploy"');
    const data = JSON.parse(fs.readFileSync(projectConfig, "utf8"));
    expect(data.commands.deploy).toEqual({
      template: "Deploy $ARGUMENTS",
      description: "Deploy app",
      agent: "build",
      model: "anthropic/claude-sonnet-5-5",
    });
    const report = buildReport(sandboxPaths(sb));
    expect(report.commands.find((item) => item.name === "deploy")).toMatchObject({
      origin: "config",
      template: "Deploy $ARGUMENTS",
      agent: "build",
      scope: "project",
    });

    const global = addCommand({
      ...sandboxPaths(sb),
      name: "release:notes",
      scope: "global",
      template: "Write notes for $ARGUMENTS",
    });
    expect(global.summary).toContain("release:notes");
    expect(fs.existsSync(sb.p("home/.config/opencode/opencode.json"))).toBe(true);

    expect(() =>
      addCommand({ ...sandboxPaths(sb), name: "deploy", scope: "global", template: "Again" }),
    ).toThrow(/already exists/);
    expect(() =>
      addCommand({ ...sandboxPaths(sb), name: "bad name", scope: "project", template: "x" }),
    ).toThrow(/Invalid command name/);
    expect(() =>
      addCommand({ ...sandboxPaths(sb), name: "empty", scope: "project", template: "  " }),
    ).toThrow(/template cannot be empty/);
  });

  test("edits and removes config commands", () => {
    const sb = sandbox();
    const configFile = sb.write("home/work/demo/.opencode/opencode.json", {
      commands: {
        deploy: { template: "Old template", description: "Old desc", agent: "build", model: "m1" },
        keep: { template: "keep" },
      },
    });

    const edited = editCommand({
      ...sandboxPaths(sb),
      name: "deploy",
      template: "New template $ARGUMENTS",
      description: "New desc",
      agent: "",
      model: "m2",
    });
    expect(edited.summary).toContain("Updated command");
    const data = JSON.parse(fs.readFileSync(configFile, "utf8"));
    expect(data.commands.deploy).toEqual({
      template: "New template $ARGUMENTS",
      description: "New desc",
      model: "m2",
    });
    expect(data.commands.keep).toEqual({ template: "keep" });
    expect(listBackups(sandboxPaths(sb))[0]).toMatchObject({ kind: "config", label: "command:deploy" });

    const dry = editCommand({
      ...sandboxPaths(sb),
      name: "deploy",
      description: "Dry desc",
      dryRun: true,
    });
    expect(dry.summary).toContain("Updated command");
    expect(JSON.parse(fs.readFileSync(configFile, "utf8")).commands.deploy.description).toBe("New desc");

    const removed = removeCommand({ ...sandboxPaths(sb), name: "deploy" });
    expect(removed.summary).toContain("Removed command");
    expect(JSON.parse(fs.readFileSync(configFile, "utf8")).commands).toEqual({ keep: { template: "keep" } });

    expect(() => editCommand({ ...sandboxPaths(sb), name: "ghost", description: "x" })).toThrow(/not found/);
    expect(() => editCommand({ ...sandboxPaths(sb), name: "keep" })).toThrow(/Nothing to edit/);
  });

  test("removes markdown commands with backup/restore and refuses runtime commands", () => {
    const sb = sandbox();
    const file = sb.write(
      "home/work/demo/.opencode/commands/release.md",
      "---\ndescription: Release\n---\n\nRelease body\n",
    );
    const original = fs.readFileSync(file, "utf8");
    sb.write("home/work/demo/.opencode/opencode.json", {
      commands: { other: { template: "Other" } },
    });

    expect(() =>
      editCommand({ ...sandboxPaths(sb), name: "release", description: "Nope" }),
    ).toThrow(/not config-defined/);

    const removed = removeCommand({ ...sandboxPaths(sb), name: "release" });
    expect(removed.summary).toContain("Removed command");
    expect(fs.existsSync(file)).toBe(false);
    const entry = listBackups(sandboxPaths(sb))[0]!;
    expect(entry.kind).toBe("command-file");
    restoreBackup({ ...sandboxPaths(sb), id: entry.id });
    expect(fs.readFileSync(file, "utf8")).toBe(original);

    const report = buildReport({
      ...sandboxPaths(sb),
      runtime: {
        available: true,
        location: sb.projectDir,
        servers: [],
        skills: [],
        skillsLoaded: true,
        commandsLoaded: true,
        commands: [{ name: "builtin", description: "Built in" }],
      },
    });
    expect(report.commands.find((item) => item.name === "builtin")!.origin).toBe("runtime");
    expect(() => removeCommand({ ...sandboxPaths(sb), name: "builtin" })).toThrow(/not found/);
  });
});
