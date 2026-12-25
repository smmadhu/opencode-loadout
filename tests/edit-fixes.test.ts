import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { addMcpServer, editSkill, setMcpDisabled } from "../src/core/edit.ts";
import { buildReport } from "../src/core/report.ts";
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

function ctx(sb: Sandbox) {
  return sandboxPaths(sb);
}

describe("symlinked config files", () => {
  test("editing a symlinked config writes through to the target and keeps the symlink", () => {
    const sb = sandbox();
    const target = sb.write("dotfiles/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["echo", "hi"] } } },
    });
    const configDir = path.join(sb.homeDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    const link = path.join(configDir, "opencode.json");
    fs.symlinkSync(target, link);

    const result = setMcpDisabled({ ...ctx(sb), name: "demo", disabled: true });
    expect(result.changes[0]!.changed).toBe(true);

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(target));
    const targetText = fs.readFileSync(target, "utf8");
    expect(targetText).toContain(`"disabled": true`);
    expect(result.changes[0]!.backupPath).toBeDefined();
    expect(fs.readFileSync(result.changes[0]!.backupPath!, "utf8")).not.toContain(`"disabled": true`);

    const report = buildReport(sandboxPaths(sb));
    expect(report.mcp.find((server) => server.name === "demo")!.disabled).toBe(true);
    // The symlink itself was not replaced with a regular file.
    expect(fs.readdirSync(configDir).filter((name) => name === "opencode.json")).toEqual(["opencode.json"]);
  });

  test("adding a server through a symlinked config updates the target", () => {
    const sb = sandbox();
    const target = sb.write("dotfiles/opencode.json", { model: "keep/me" });
    const configDir = path.join(sb.homeDir, ".config", "opencode");
    fs.mkdirSync(configDir, { recursive: true });
    const link = path.join(configDir, "opencode.json");
    fs.symlinkSync(target, link);

    addMcpServer({
      ...ctx(sb),
      name: "added",
      scope: "global",
      definition: { type: "remote", url: "https://example.com/mcp" },
    });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    const targetText = fs.readFileSync(target, "utf8");
    expect(targetText).toContain(`"added"`);
    expect(targetText).toContain(`"model": "keep/me"`);
  });

  test("editing a symlinked SKILL.md writes through and keeps the symlink", () => {
    const sb = sandbox();
    const target = sb.write("dotfiles/sym-skill.md", skillDoc("description: Old description", "# Body\n"));
    const dir = sb.p("home/work/demo/.opencode/skills/sym-skill");
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, "SKILL.md");
    fs.symlinkSync(target, link);

    editSkill({ ...ctx(sb), id: "sym-skill", description: "New description" });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toContain("description: New description");
    expect(fs.readFileSync(target, "utf8")).toContain("# Body");
    expect(buildReport(sandboxPaths(sb)).skills[0]!.description).toBe("New description");
  });
});

describe("project scope stays inside the project", () => {
  test("mcp add creates a local project config instead of using an ancestor config", () => {
    const sb = sandbox();
    const ancestor = sb.write("home/work/.opencode/opencode.json", {
      mcp: { servers: { ancestor: { type: "local", command: ["echo", "ancestor"] } } },
    });
    const ancestorDirect = sb.write("home/work/opencode.json", {
      mcp: { servers: { ancestor2: { type: "local", command: ["echo", "ancestor2"] } } },
    });
    const beforeAncestor = fs.readFileSync(ancestor, "utf8");
    const beforeAncestorDirect = fs.readFileSync(ancestorDirect, "utf8");

    const result = addMcpServer({
      ...ctx(sb),
      name: "local-one",
      scope: "project",
      definition: { type: "local", command: ["echo", "hi"] },
    });
    const expectedFile = sb.p("home/work/demo/.opencode/opencode.json");
    expect(result.changes[0]!.file).toBe(expectedFile);
    expect(fs.existsSync(expectedFile)).toBe(true);
    expect(fs.readFileSync(ancestor, "utf8")).toBe(beforeAncestor);
    expect(fs.readFileSync(ancestorDirect, "utf8")).toBe(beforeAncestorDirect);

    const server = buildReport(sandboxPaths(sb)).mcp.find((item) => item.name === "local-one")!;
    expect(server.source.path).toBe(expectedFile);
    expect(server.source.kind).toBe("project-dotopencode");
  });

  test("mcp add uses an existing config inside the project", () => {
    const sb = sandbox();
    const projectConfig = sb.write("home/work/demo/opencode.json", { model: "keep/me" });
    const result = addMcpServer({
      ...ctx(sb),
      name: "local-one",
      scope: "project",
      definition: { type: "local", command: ["echo", "hi"] },
    });
    expect(result.changes[0]!.file).toBe(projectConfig);
    expect(fs.existsSync(sb.p("home/work/demo/.opencode/opencode.json"))).toBe(false);
  });
});
