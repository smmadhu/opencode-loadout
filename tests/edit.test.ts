import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import {
  EditError,
  addMcpServer,
  addSkill,
  editMcpServer,
  editSkill,
  mcpDefinitionFromInput,
  readMcpServerDefinition,
  removeMcpServer,
  removeSkill,
  setMcpDisabled,
} from "../src/core/edit.ts";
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

function ctx(sb: Sandbox, dryRun = false) {
  return { ...sandboxPaths(sb), dryRun };
}

function report(sb: Sandbox) {
  return buildReport(sandboxPaths(sb));
}

describe("MCP enable / disable", () => {
  test("disables, enables, backs up and preserves comments and unrelated config", () => {
    const sb = sandbox();
    const configFile = sb.write(
      "home/.config/opencode/opencode.json",
      `{
  // keep this comment
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      // server comment
      "demo": { "type": "local", "command": ["npx", "demo"], "environment": { "TOKEN": "{env:DEMO_TOKEN}" }, },
    },
  },
  "model": "keep/me",
}
`,
    );

    const disabled = setMcpDisabled({ ...ctx(sb), name: "demo", disabled: true });
    expect(disabled.summary).toContain("Disabled MCP server");
    expect(disabled.changes[0]!.changed).toBe(true);
    expect(disabled.changes[0]!.backupPath).toBeDefined();
    expect(fs.readFileSync(disabled.changes[0]!.backupPath!, "utf8")).toContain(`"model": "keep/me"`);

    const afterDisable = fs.readFileSync(configFile, "utf8");
    expect(afterDisable).toContain("// keep this comment");
    expect(afterDisable).toContain(`"model": "keep/me"`);
    expect(afterDisable).toContain(`"disabled": true`);
    expect(report(sb).mcp[0]!.disabled).toBe(true);

    const enabled = setMcpDisabled({ ...ctx(sb), name: "demo", disabled: false });
    expect(enabled.changes[0]!.changed).toBe(true);
    const afterEnable = fs.readFileSync(configFile, "utf8");
    expect(afterEnable).not.toContain(`"disabled"`);
    expect(afterEnable).toContain("// keep this comment");
    expect(report(sb).mcp[0]!.disabled).toBe(false);

    const noop = setMcpDisabled({ ...ctx(sb), name: "demo", disabled: false });
    expect(noop.changes).toEqual([]);
    expect(noop.summary).toContain("already enabled");
  });

  test("dry-run does not write or create backups", () => {
    const sb = sandbox();
    const file = sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["echo", "hi"] } } },
    });
    const before = fs.readFileSync(file, "utf8");
    const result = setMcpDisabled({ ...ctx(sb, true), name: "demo", disabled: true });
    expect(result.changes[0]!.changed).toBe(true);
    expect(result.changes[0]!.diff.join("\n")).toContain("+ ");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readdirSync(path.dirname(file)).filter((name) => name.includes("loadout-bak"))).toEqual([]);
  });

  test("errors on unknown servers", () => {
    const sb = sandbox();
    expect(() => setMcpDisabled({ ...ctx(sb), name: "ghost", disabled: true })).toThrow(EditError);
  });

  test("edits the legacy mcp.<name> shape in place", () => {
    const sb = sandbox();
    const file = sb.write("home/.config/opencode/opencode.json", {
      mcp: { legacy: { type: "local", command: ["echo", "legacy"] } },
    });
    const result = setMcpDisabled({ ...ctx(sb), name: "legacy", disabled: true });
    expect(result.changes[0]!.changed).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toContain(`"disabled": true`);
    const server = report(sb).mcp.find((item) => item.name === "legacy")!;
    expect(server.disabled).toBe(true);
    expect(server.legacyFormat).toBe(true);
  });
});

describe("MCP add / edit / remove", () => {
  test("adds a server to a new global config and validates input", () => {
    const sb = sandbox();
    const definition = mcpDefinitionFromInput({
      type: "remote",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer {env:MCP_TOKEN}" },
    });
    const dry = addMcpServer({ ...ctx(sb, true), name: "example", scope: "global", definition });
    expect(dry.changes[0]!.created).toBe(true);
    const dryDiff = dry.changes[0]!.diff.join("\n");
    expect(dryDiff).toContain(`+   "$schema": "https://opencode.ai/config.json",`);
    expect(dryDiff).toContain(`"example"`);
    expect(fs.existsSync(sb.p("home/.config/opencode/opencode.json"))).toBe(false);

    const result = addMcpServer({ ...ctx(sb), name: "example", scope: "global", definition });
    expect(result.changes[0]!.created).toBe(true);
    expect(result.changes[0]!.changed).toBe(true);
    const text = fs.readFileSync(result.changes[0]!.file, "utf8");
    expect(text).toContain(`"$schema": "https://opencode.ai/config.json"`);
    expect(text).toContain(`"example"`);

    const added = report(sb).mcp.find((server) => server.name === "example")!;
    expect(added.type).toBe("remote");
    expect(added.url).toBe("https://mcp.example.com/mcp");
    expect(added.headers[0]!.refs).toEqual(["MCP_TOKEN"]);

    expect(() => addMcpServer({ ...ctx(sb), name: "example", scope: "global", definition })).toThrow(/already exists/);
    expect(() =>
      addMcpServer({ ...ctx(sb), name: "bad name", scope: "global", definition }),
    ).toThrow(/Invalid MCP server name/);
    expect(() =>
      addMcpServer({
        ...ctx(sb),
        name: "invalid",
        scope: "global",
        definition: { type: "remote", url: "not a url" },
      }),
    ).toThrow(/url/i);
    expect(() =>
      addMcpServer({
        ...ctx(sb),
        name: "invalid-local",
        scope: "global",
        definition: { type: "local" },
      }),
    ).toThrow(/command/i);
    // Nothing invalid was written.
    expect(report(sb).mcp.map((server) => server.name)).toEqual(["example"]);
  });

  test("adds to project scope using an existing project config file", () => {
    const sb = sandbox();
    const projectConfig = sb.write(
      "home/work/demo/opencode.json",
      `{\n  // project comment\n  "model": "keep/me"\n}\n`,
    );
    const result = addMcpServer({
      ...ctx(sb),
      name: "local-one",
      scope: "project",
      definition: mcpDefinitionFromInput({ type: "local", command: ["npx", "-y", "demo-mcp"], environment: { LOG: "info" } }),
    });
    expect(result.changes[0]!.file).toBe(projectConfig);
    const text = fs.readFileSync(projectConfig, "utf8");
    expect(text).toContain("// project comment");
    expect(text).toContain(`"model": "keep/me"`);
    expect(text).toContain(`"local-one"`);
    expect(report(sb).mcp[0]!.source.scope).toBe("project");
  });

  test("force-add overrides an existing definition and warns about other layers", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
    });
    const result = addMcpServer({
      ...ctx(sb),
      name: "shared",
      scope: "project",
      force: true,
      definition: { type: "remote", url: "https://shared.example.com/mcp" },
    });
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain("also defined");
    const server = report(sb).mcp.find((item) => item.name === "shared")!;
    expect(server.type).toBe("remote");
    expect(server.overridden).toHaveLength(1);
  });

  test("edits an existing definition preserving unrelated fields and migrating legacy shape", () => {
    const sb = sandbox();
    const file = sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          demo: {
            type: "local",
            command: ["npx", "old"],
            environment: { KEEP: "yes", TOKEN: "{env:TOKEN}" },
          },
        },
      },
      permissions: [{ action: "skill", resource: "*", effect: "allow" }],
    });

    const current = readMcpServerDefinition({ ...sandboxPaths(sb), name: "demo" })!;
    expect(current.definition).toEqual({
      type: "local",
      command: ["npx", "old"],
      environment: { KEEP: "yes", TOKEN: "{env:TOKEN}" },
    });
    const merged = { ...current.definition, command: ["npx", "new"] };
    const result = editMcpServer({ ...ctx(sb), name: "demo", definition: merged });
    expect(result.changes[0]!.changed).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("npx");
    expect(text).toContain(`"new"`);
    expect(text).toContain(`"KEEP": "yes"`);
    expect(text).toContain(`"action": "skill"`);
    expect(report(sb).mcp[0]!.command).toEqual(["npx", "new"]);

    // Legacy shape migration.
    const legacyFile = sb.write("home/work/demo/opencode.json", {
      mcp: { old: { type: "local", command: ["echo", "old"] } },
    });
    const migrated = editMcpServer({
      ...ctx(sb),
      name: "old",
      definition: { type: "local", command: ["echo", "new"] },
    });
    expect(migrated.summary).toContain("migrated from legacy");
    const legacyText = fs.readFileSync(legacyFile, "utf8");
    const parsedLegacy = JSON.parse(legacyText) as {
      mcp: { old?: unknown; servers?: Record<string, { command: string[] }> };
    };
    expect(parsedLegacy.mcp.old).toBeUndefined();
    expect(parsedLegacy.mcp.servers?.old?.command).toEqual(["echo", "new"]);
    const old = report(sb).mcp.find((item) => item.name === "old")!;
    expect(old.legacyFormat).toBe(false);
    expect(old.command).toEqual(["echo", "new"]);
  });

  test("editing a shadowed layer warns and edits only that layer when scope is given", () => {
    const sb = sandbox();
    const globalFile = sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://example.com/mcp" } } },
    });
    const result = editMcpServer({
      ...ctx(sb),
      name: "shared",
      scope: "global",
      definition: { type: "local", command: ["echo", "global2"] },
    });
    expect(result.warnings[0]).toContain("currently takes precedence");
    expect(fs.readFileSync(globalFile, "utf8")).toContain("global2");
    // Project definition still wins.
    expect(report(sb).mcp.find((item) => item.name === "shared")!.type).toBe("remote");
  });

  test("removes a server from the winning layer, warns about shadowed definitions and backs up", () => {
    const sb = sandbox();
    const globalFile = sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
    });
    const projectFile = sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://example.com/mcp" } } },
    });

    const removed = removeMcpServer({ ...ctx(sb), name: "shared" });
    expect(removed.warnings[0]).toContain("will become active");
    expect(fs.readFileSync(projectFile, "utf8")).not.toContain("shared");
    expect(fs.readFileSync(globalFile, "utf8")).toContain("shared");
    expect(removed.changes[0]!.backupPath).toBeDefined();
    expect(report(sb).mcp.find((item) => item.name === "shared")!.source.scope).toBe("global");

    const dry = removeMcpServer({ ...ctx(sb, true), name: "shared" });
    expect(dry.changes[0]!.changed).toBe(true);
    expect(report(sb).mcp.some((item) => item.name === "shared")).toBe(true);

    const forcedScope = removeMcpServer({ ...ctx(sb), name: "shared", scope: "global" });
    expect(forcedScope.changes[0]!.changed).toBe(true);
    expect(report(sb).mcp.some((item) => item.name === "shared")).toBe(false);
    expect(() => removeMcpServer({ ...ctx(sb), name: "ghost" })).toThrow(/not found/);
  });
});

describe("skill add / edit / remove", () => {
  test("adds a project skill and discovers it", () => {
    const sb = sandbox();
    const dry = addSkill({
      ...ctx(sb, true),
      id: "release-notes",
      scope: "project",
      name: "Release Notes",
      description: "Prepare release notes",
      body: "# Workflow\n\n1. Read changes\n",
    });
    expect(dry.changes[0]!.diff.join("\n")).toContain("+ description: Prepare release notes");
    expect(fs.existsSync(sb.p("home/work/demo/.opencode/skills/release-notes"))).toBe(false);

    const result = addSkill({
      ...ctx(sb),
      id: "release-notes",
      scope: "project",
      name: "Release Notes",
      description: "Prepare release notes",
      body: "# Workflow\n\n1. Read changes\n",
    });
    expect(result.changes[0]!.file).toBe(sb.p("home/work/demo/.opencode/skills/release-notes/SKILL.md"));
    const skill = report(sb).skills.find((item) => item.id === "release-notes")!;
    expect(skill.name).toBe("Release Notes");
    expect(skill.description).toBe("Prepare release notes");
    expect(skill.autoinvoke).toBe(true);
    expect(skill.scope).toBe("project");
    expect(fs.readFileSync(skill.path, "utf8")).toContain("# Workflow");

    // Default body and autoinvoke false in global scope.
    addSkill({ ...ctx(sb), id: "global-one", scope: "global", description: "Global skill", autoinvoke: false });
    const global = report(sb).skills.find((item) => item.id === "global-one")!;
    expect(global.autoinvoke).toBe(false);
    expect(global.hiddenFromModel).toBe(true);
    expect(global.scope).toBe("global");
    expect(fs.readFileSync(global.path, "utf8")).toContain("Describe when and how to use this skill.");

    expect(() =>
      addSkill({ ...ctx(sb), id: "release-notes", scope: "global", description: "duplicate id" }),
    ).toThrow(/already exists/);
    expect(() => addSkill({ ...ctx(sb), id: "Bad_ID", scope: "global", description: "x" })).toThrow(/Invalid skill ID/);
    expect(() => addSkill({ ...ctx(sb), id: "empty-desc", scope: "global", description: "   " })).toThrow(
      /description is required/i,
    );
  });

  test("edits description, name and autoinvoke without touching the body and backs up", () => {
    const sb = sandbox();
    const file = sb.write(
      "home/work/demo/.opencode/skills/demo/SKILL.md",
      skillDoc("name: Demo\ndescription: Old text\n# keep comment", "# Body\n\nKeep me intact.\n"),
    );

    const edited = editSkill({ ...ctx(sb), id: "demo", description: "New: description" });
    expect(edited.changes[0]!.changed).toBe(true);
    expect(edited.changes[0]!.backupPath).toBeDefined();
    expect(fs.readFileSync(edited.changes[0]!.backupPath!, "utf8")).toContain("Old text");
    const after = fs.readFileSync(file, "utf8");
    expect(after).toContain("# keep comment");
    expect(after).toContain("Keep me intact.");
    expect(report(sb).skills[0]!.description).toBe("New: description");

    const hidden = editSkill({ ...ctx(sb), id: "demo", autoinvoke: false });
    expect(hidden.changes[0]!.changed).toBe(true);
    expect(report(sb).skills[0]!.autoinvoke).toBe(false);
    expect(report(sb).skills[0]!.hiddenFromModel).toBe(true);

    const shown = editSkill({ ...ctx(sb), id: "demo", autoinvoke: true });
    expect(shown.changes[0]!.changed).toBe(true);
    expect(report(sb).skills[0]!.autoinvoke).toBe(true);
    expect(report(sb).skills[0]!.hiddenFromModel).toBe(false);

    const renamed = editSkill({ ...ctx(sb), id: "demo", name: "New Display Name" });
    expect(renamed.changes[0]!.changed).toBe(true);
    expect(report(sb).skills[0]!.name).toBe("New Display Name");

    const noop = editSkill({ ...ctx(sb), id: "demo", description: "New: description" });
    expect(noop.changes[0]!.changed).toBe(false);

    const dry = editSkill({ ...ctx(sb, true), id: "demo", description: "Dry run text" });
    expect(dry.changes[0]!.changed).toBe(true);
    expect(report(sb).skills[0]!.description).toBe("New: description");

    expect(() => editSkill({ ...ctx(sb), id: "ghost", description: "x" })).toThrow(/not found/);
    expect(() => editSkill({ ...ctx(sb), id: "demo" })).toThrow(/Nothing to edit/);
  });

  test("editing a denied skill to autoinvoke warns that permissions still hide it", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      permissions: [{ action: "skill", resource: "blocked", effect: "deny" }],
    });
    sb.write("home/work/demo/.opencode/skills/blocked/SKILL.md", skillDoc("description: Blocked"));
    const result = editSkill({ ...ctx(sb), id: "blocked", autoinvoke: true });
    expect(result.warnings[0]).toContain("still denies");
    expect(report(sb).skills[0]!.hiddenFromModel).toBe(true);
  });

  test("removes a directory skill and a flat skill with backups", () => {
    const sb = sandbox();
    const dirFile = sb.write(
      "home/work/demo/.opencode/skills/folder-skill/SKILL.md",
      skillDoc("description: Folder skill"),
    );
    sb.write("home/work/demo/.opencode/skills/folder-skill/extra.md", "supporting file");
    const flatFile = sb.write("home/work/demo/.opencode/skills/flat-skill.md", skillDoc("description: Flat skill"));

    const dry = removeSkill({ ...ctx(sb, true), id: "folder-skill" });
    expect(dry.changes[0]!.changed).toBe(true);
    expect(fs.existsSync(dirFile)).toBe(true);

    const removedDir = removeSkill({ ...ctx(sb), id: "folder-skill" });
    expect(removedDir.changes[0]!.backupPath).toBeDefined();
    expect(fs.existsSync(sb.p("home/work/demo/.opencode/skills/folder-skill"))).toBe(false);
    expect(fs.existsSync(removedDir.changes[0]!.backupPath!)).toBe(true);
    expect(fs.existsSync(path.join(removedDir.changes[0]!.backupPath!, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(removedDir.changes[0]!.backupPath!, "extra.md"))).toBe(true);

    const removedFlat = removeSkill({ ...ctx(sb), id: "flat-skill" });
    expect(fs.existsSync(flatFile)).toBe(false);
    expect(fs.existsSync(removedFlat.changes[0]!.backupPath!)).toBe(true);
    expect(removedFlat.changes[0]!.backupPath!.endsWith(".md")).toBe(true);

    expect(report(sb).skills).toEqual([]);
    expect(() => removeSkill({ ...ctx(sb), id: "ghost" })).toThrow(/not found/);
  });

  test("removing a shadowing skill warns and reveals the lower-precedence skill", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/skills/shared/SKILL.md", skillDoc("description: Global copy"));
    sb.write("home/work/demo/.opencode/skills/shared/SKILL.md", skillDoc("description: Project copy"));

    const result = removeSkill({ ...ctx(sb), id: "shared" });
    expect(result.warnings[0]).toContain("will become active");
    const remaining = report(sb).skills.find((item) => item.id === "shared")!;
    expect(remaining.description).toBe("Global copy");
    expect(remaining.scope).toBe("global");
  });
});
