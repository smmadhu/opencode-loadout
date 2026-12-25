import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { removePluginFromConfig, setPluginConfigEnabled } from "../src/core/edit.ts";
import { canonicalDirectory, mergeProjectList } from "../src/core/projects.ts";
import { buildReport } from "../src/core/report.ts";
import { buildPluginRows, buildProjectRows, pluginDetailLines } from "../src/tui/view.ts";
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

describe("plugin config enable/remove edits", () => {
  test("removes and re-enables config plugin entries while preserving JSONC comments", () => {
    const sb = sandbox();
    const configFile = sb.write(
      "home/work/demo/.opencode/opencode.json",
      `{
  // keep this comment
  "plugins": [
    "pkg-a",
    { "package": "pkg-b", "options": { "token": "{env:TOKEN}" } },
    "-ghost",
  ],
  "model": "keep/me",
}
`,
    );

    const removed = removePluginFromConfig({
      ...sandboxPaths(sb),
      target: "pkg-a",
      configPath: configFile,
      scope: "project",
    });
    expect(removed.summary).toContain('Removed plugin "pkg-a"');
    expect(removed.changes[0]!.backupPath).toBeDefined();
    const afterRemove = fs.readFileSync(configFile, "utf8");
    expect(afterRemove).toContain("// keep this comment");
    expect(afterRemove).toContain("pkg-b");
    expect(afterRemove).toContain('"model": "keep/me"');
    expect(afterRemove).not.toContain('"pkg-a"');

    // Object entry is matched by package.
    const removedObject = removePluginFromConfig({
      ...sandboxPaths(sb),
      target: "pkg-b",
      configPath: configFile,
      scope: "project",
    });
    expect(removedObject.summary).toContain("pkg-b");
    const afterObject = fs.readFileSync(configFile, "utf8");
    expect(afterObject).not.toContain('"pkg-b"');
    expect(afterObject).toContain("-ghost");

    // Enabling a removed/disabled target replaces the "-target" directive.
    const enabled = setPluginConfigEnabled({
      ...sandboxPaths(sb),
      target: "ghost",
      resolved: "ghost",
      configPath: configFile,
      scope: "project",
    });
    expect(enabled.summary).toContain('Enabled plugin "ghost"');
    const afterEnable = fs.readFileSync(configFile, "utf8");
    expect(afterEnable).not.toContain("-ghost");
    expect(afterEnable).toContain('"ghost"');
    expect(afterEnable).toContain("// keep this comment");

    // Already enabled → no changes.
    const again = setPluginConfigEnabled({
      ...sandboxPaths(sb),
      target: "ghost",
      resolved: "ghost",
      configPath: configFile,
      scope: "project",
    });
    expect(again.summary).toContain("already enabled");
    expect(again.changes[0]!.changed).toBe(false);

    // Append a new plugin to an existing array.
    const appended = setPluginConfigEnabled({
      ...sandboxPaths(sb),
      target: "new-pkg",
      scope: "project",
    });
    expect(appended.summary).toContain('Enabled plugin "new-pkg"');
    expect(fs.readFileSync(configFile, "utf8")).toContain("new-pkg");

    // Dry-run previews without writing.
    const beforeDry = fs.readFileSync(configFile, "utf8");
    const dry = removePluginFromConfig({
      ...sandboxPaths(sb),
      target: "new-pkg",
      scope: "project",
      dryRun: true,
    });
    expect(dry.summary).toContain("Removed plugin");
    expect(fs.readFileSync(configFile, "utf8")).toBe(beforeDry);
  });

  test("creates a config when enabling into a scope without one, and cleans duplicate remove directives", () => {
    const sb = sandbox();
    const dry = setPluginConfigEnabled({
      ...sandboxPaths(sb),
      target: "remote-pkg",
      resolved: "remote-pkg",
      scope: "global",
      dryRun: true,
    });
    expect(dry.summary).toContain("Enabled plugin");
    expect(fs.existsSync(sb.p("home/.config/opencode/opencode.json"))).toBe(false);

    const created = setPluginConfigEnabled({
      ...sandboxPaths(sb),
      target: "remote-pkg",
      resolved: "remote-pkg",
      scope: "global",
    });
    const globalFile = sb.p("home/.config/opencode/opencode.json");
    expect(created.summary).toContain(globalFile);
    expect(JSON.parse(fs.readFileSync(globalFile, "utf8")).plugins).toEqual(["remote-pkg"]);

    const configFile = sb.write("home/work/demo/.opencode/opencode.json", {
      plugins: ["-dup", "-dup", "other"],
    });
    setPluginConfigEnabled({
      ...sandboxPaths(sb),
      target: "dup",
      resolved: "dup",
      configPath: configFile,
      scope: "project",
    });
    const plugins = JSON.parse(fs.readFileSync(configFile, "utf8")).plugins;
    expect(plugins).toEqual(["dup", "other"]);

    expect(() =>
      removePluginFromConfig({ ...sandboxPaths(sb), target: "not-there", configPath: configFile }),
    ).toThrow(/not enabled/);
  });

  test("plugin rows/detail expose update state", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", { plugins: ["pkg-a"] });
    const report = buildReport({
      ...sandboxPaths(sb),
      runtime: {
        available: true,
        location: sb.projectDir,
        servers: [],
        skills: [],
        skillsLoaded: true,
        pluginsLoaded: true,
        plugins: [
          {
            id: "pkg-a",
            source: { type: "package", target: "pkg-a", version: "1.0.0", outdated: true },
            features: { server: true },
            state: { status: "active" },
          },
        ],
      },
    });
    const plugin = report.plugins[0]!;
    expect(plugin.outdated).toBe(true);
    expect(plugin.target).toBe("pkg-a");
    const rows = buildPluginRows(report, "");
    expect(rows[0]!.meta).toContain("update available");
    const detail = pluginDetailLines(plugin, report, 70, (p) => p)
      .map((line) => line.text)
      .join("\n");
    expect(detail).toContain("update available");
  });
});

describe("project list merging and ordering", () => {
  test("keeps previously visited projects and dedupes canonical/symlinked directories", () => {
    const sb = sandbox();
    const a = sb.p("home/work/a");
    const b = sb.p("home/work/b");
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    const alias = sb.p("alias-a");
    fs.symlinkSync(a, alias);

    const merged = mergeProjectList([
      [{ directory: a, name: "A" }],
      [{ directory: alias }],
      [{ directory: b }],
      [{ directory: b }],
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({ directory: a, name: "A" });
    expect(merged[1]).toEqual({ directory: b });

    // Previously visited project remains when a later runtime list omits it.
    const afterJump = mergeProjectList([
      [{ directory: b }],
      [{ directory: alias }, { directory: b }],
    ]);
    expect(afterJump.map((project) => canonicalDirectory(project.directory))).toEqual([
      canonicalDirectory(b),
      canonicalDirectory(a),
    ]);
  });
});

describe("projects only-with-overrides filter", () => {
  test("buildProjectRows can limit to projects that override global definitions", () => {
    const sb = sandbox();
    const cleanDir = sb.p("home/work/clean");
    const overrideDir = sb.p("home/work/override");
    fs.mkdirSync(cleanDir, { recursive: true });
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
    });
    sb.write("home/work/override/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://example.com/mcp" } } },
    });
    sb.write("home/work/clean/.opencode/opencode.json", {
      mcp: { servers: { only: { type: "local", command: ["echo", "local"] } } },
    });

    const report = buildReport({
      ...sandboxPaths(sb),
      projectDir: cleanDir,
      runtime: {
        available: true,
        location: cleanDir,
        servers: [],
        skills: [],
        skillsLoaded: true,
        projectsLoaded: true,
        projects: [{ directory: cleanDir }, { directory: overrideDir }],
      },
    });
    expect(report.crossProject.projects).toHaveLength(2);
    const all = buildProjectRows(report, "", (p) => p);
    expect(all).toHaveLength(2);
    const only = buildProjectRows(report, "", (p) => p, true);
    expect(only).toHaveLength(1);
    expect(only[0]!.project.directory).toBe(overrideDir);
    expect(only[0]!.project.overrides.map((item) => item.name)).toEqual(["shared"]);
  });
});
