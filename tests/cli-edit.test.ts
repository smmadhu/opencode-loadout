import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { createSandbox, type Sandbox } from "./helpers.ts";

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
  return {
    code: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function listJson(sb: Sandbox) {
  const result = runCli(sb, ["list", "--json", "--offline"]);
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout);
}

describe("loadout mcp CLI edits", () => {
  test("add remote (global) and local (project) with JSON and dry-run", () => {
    const sb = sandbox();

    const dry = runCli(sb, [
      "mcp",
      "add",
      "context7",
      "--global",
      "--url",
      "https://mcp.context7.com/mcp",
      "--dry-run",
      "--json",
    ]);
    expect(dry.code).toBe(0);
    const dryData = JSON.parse(dry.stdout);
    expect(dryData).toMatchObject({ ok: true, dryRun: true });
    expect(dryData.changes[0].created).toBe(true);
    expect(dryData.changes[0].diff.join("\n")).toContain("https://mcp.context7.com/mcp");
    expect(fs.existsSync(sb.p("home/.config/opencode/opencode.json"))).toBe(false);

    const added = runCli(sb, [
      "mcp",
      "add",
      "context7",
      "--global",
      "--url",
      "https://mcp.context7.com/mcp",
      "--header",
      "CONTEXT7_API_KEY={env:CONTEXT7_API_KEY}",
      "--json",
    ]);
    expect(added.code).toBe(0);
    const addedData = JSON.parse(added.stdout);
    expect(addedData.changes[0].file).toBe(sb.p("home/.config/opencode/opencode.json"));
    expect(addedData.changes[0].created).toBe(true);
    expect(fs.existsSync(addedData.changes[0].file)).toBe(true);

    const local = runCli(sb, [
      "mcp",
      "add",
      "local-one",
      "--env",
      "LOG_LEVEL=debug",
      "--",
      "npx",
      "-y",
      "demo-mcp",
    ]);
    expect(local.code).toBe(0);
    expect(local.stdout).toContain(`Added MCP server "local-one"`);
    expect(local.stdout).toContain(`"command"`);
    expect(fs.existsSync(sb.p("home/work/demo/.opencode/opencode.json"))).toBe(true);

    const data = listJson(sb);
    const names = data.mcp.map((server: { name: string }) => server.name);
    expect(names).toEqual(["context7", "local-one"]);
    const context7 = data.mcp.find((server: { name: string }) => server.name === "context7");
    expect(context7.headers[0].key).toBe("CONTEXT7_API_KEY");
    expect(context7.headers[0].refs).toEqual(["CONTEXT7_API_KEY"]);
    const localOne = data.mcp.find((server: { name: string }) => server.name === "local-one");
    expect(localOne.command).toEqual(["npx", "-y", "demo-mcp"]);
    expect(localOne.environment[0]).toMatchObject({ key: "LOG_LEVEL", display: "***" });
  });

  test("duplicate add fails unless --force; validation errors exit 1; usage errors exit 2", () => {
    const sb = sandbox();
    expect(runCli(sb, ["mcp", "add", "demo", "--global", "--url", "https://example.com/mcp"]).code).toBe(0);

    const duplicate = runCli(sb, ["mcp", "add", "demo", "--global", "--url", "https://other.example.com/mcp"]);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain("already exists");

    const forced = runCli(sb, ["mcp", "add", "demo", "--global", "--force", "--url", "https://other.example.com/mcp"]);
    expect(forced.code).toBe(0);
    expect(listJson(sb).mcp[0].url).toBe("https://other.example.com/mcp");

    const invalidUrl = runCli(sb, ["mcp", "add", "bad", "--global", "--url", "not a url"]);
    expect(invalidUrl.code).toBe(1);
    expect(invalidUrl.stderr).toContain("url");

    const invalidName = runCli(sb, ["mcp", "add", "bad name", "--global", "--url", "https://example.com/mcp"]);
    expect(invalidName.code).toBe(1);
    expect(invalidName.stderr).toContain("Invalid MCP server name");

    const missingTarget = runCli(sb, ["mcp", "add", "notarget", "--global"]);
    expect(missingTarget.code).toBe(2);
    expect(missingTarget.stderr).toContain("requires --url");

    const bothTargets = runCli(sb, ["mcp", "add", "both", "--global", "--url", "https://x.example.com/mcp", "--", "echo"]);
    expect(bothTargets.code).toBe(2);
    expect(bothTargets.stderr).toContain("not both");

    const noEditOptions = runCli(sb, ["mcp", "edit", "demo"]);
    expect(noEditOptions.code).toBe(2);
    expect(noEditOptions.stderr).toContain("requires at least one");

    const missingName = runCli(sb, ["mcp", "remove"]);
    expect(missingName.code).toBe(2);
    expect(missingName.stderr).toContain("requires a server name");

    const ghost = runCli(sb, ["mcp", "enable", "ghost"]);
    expect(ghost.code).toBe(1);
    expect(ghost.stderr).toContain("not found");

    const badEnv = runCli(sb, ["mcp", "add", "x", "--global", "--url", "https://x.example.com/mcp", "--env", "NOEQUALS"]);
    expect(badEnv.code).toBe(2);
    expect(badEnv.stderr).toContain("KEY=VALUE");
  });

  test("disable, enable, edit and remove modify the right file with backup and dry-run", () => {
    const sb = sandbox();
    const configFile = sb.write(
      "home/.config/opencode/opencode.json",
      `{\n  // comment kept\n  "mcp": {\n    "servers": {\n      "demo": { "type": "local", "command": ["echo", "old"], "environment": { "KEEP": "1" } },\n    },\n  },\n}\n`,
    );

    const disabled = runCli(sb, ["mcp", "disable", "demo", "--no-color"]);
    expect(disabled.code).toBe(0);
    expect(disabled.stdout).toContain("Disabled MCP server");
    expect(disabled.stdout).toMatch(/\+\s+"disabled": true/);
    expect(disabled.stdout).toContain("backup");
    expect(fs.readFileSync(configFile, "utf8")).toContain("// comment kept");
    expect(fs.readFileSync(configFile, "utf8")).toContain(`"disabled": true`);
    expect(listJson(sb).mcp[0].disabled).toBe(true);

    const enabled = runCli(sb, ["mcp", "enable", "demo", "--json"]);
    expect(enabled.code).toBe(0);
    expect(JSON.parse(enabled.stdout).changes[0].backupPath).toBeDefined();
    expect(fs.readFileSync(configFile, "utf8")).not.toContain(`"disabled"`);

    const edited = runCli(sb, ["mcp", "edit", "demo", "--env", "NEW=2", "--json"]);
    expect(edited.code).toBe(0);
    const data = listJson(sb).mcp[0];
    const env = new Map(data.environment.map((entry: { key: string }) => [entry.key, entry]));
    expect(env.has("KEEP")).toBe(true);
    expect(env.has("NEW")).toBe(true);

    // Switching type via --url removes the local command.
    const remote = runCli(sb, ["mcp", "edit", "demo", "--url", "https://example.com/mcp", "--json"]);
    expect(remote.code).toBe(0);
    const remoteServer = listJson(sb).mcp[0];
    expect(remoteServer.type).toBe("remote");
    expect(remoteServer.url).toBe("https://example.com/mcp");
    expect(remoteServer.command).toBeUndefined();

    // Switching back via -- <command...>.
    const local = runCli(sb, ["mcp", "edit", "demo", "--json", "--", "npx", "new-mcp"]);
    expect(local.code).toBe(0);
    const localServer = listJson(sb).mcp[0];
    expect(localServer.type).toBe("local");
    expect(localServer.command).toEqual(["npx", "new-mcp"]);
    expect(localServer.url).toBeUndefined();

    const dryRemove = runCli(sb, ["mcp", "remove", "demo", "--dry-run", "--no-color"]);
    expect(dryRemove.code).toBe(0);
    expect(dryRemove.stdout).toContain("dry run — nothing was written");
    expect(listJson(sb).mcp).toHaveLength(1);

    const removed = runCli(sb, ["mcp", "remove", "demo", "--json"]);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.stdout).changes[0].backupPath).toBeDefined();
    expect(listJson(sb).mcp).toEqual([]);
  });

  test("remove from a shadowed layer with --global warns", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { shared: { type: "local", command: ["echo", "global"] } } },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://example.com/mcp" } } },
    });
    const result = runCli(sb, ["mcp", "edit", "shared", "--global", "--env", "X=1", "--no-color"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("currently takes precedence");
    // Project still wins.
    expect(listJson(sb).mcp[0].type).toBe("remote");
  });
});

describe("loadout skill CLI edits", () => {
  test("add, edit, remove and dry-run for skills", () => {
    const sb = sandbox();

    const dry = runCli(sb, [
      "skill",
      "add",
      "release-notes",
      "--name",
      "Release Notes",
      "--description",
      "Prepare release notes",
      "--dry-run",
      "--json",
    ]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ ok: true, dryRun: true });
    expect(fs.existsSync(sb.p("home/work/demo/.opencode/skills/release-notes"))).toBe(false);

    const added = runCli(sb, [
      "skill",
      "add",
      "release-notes",
      "--name",
      "Release Notes",
      "--description",
      "Prepare release notes",
      "--body",
      "# Steps\n\n1. Do it\n",
      "--json",
    ]);
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout).changes[0].file).toBe(
      sb.p("home/work/demo/.opencode/skills/release-notes/SKILL.md"),
    );
    const skills = listJson(sb).skills;
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      id: "release-notes",
      name: "Release Notes",
      description: "Prepare release notes",
      autoinvoke: true,
      scope: "project",
    });

    const globalAdd = runCli(sb, ["skill", "add", "global-one", "--global", "--description", "Global skill"]);
    expect(globalAdd.code).toBe(0);
    expect(fs.existsSync(sb.p("home/.config/opencode/skills/global-one/SKILL.md"))).toBe(true);

    const edited = runCli(sb, [
      "skill",
      "edit",
      "release-notes",
      "--description",
      "Updated description",
      "--disable",
      "--json",
    ]);
    expect(edited.code).toBe(0);
    const editedSkill = listJson(sb).skills.find((skill: { id: string }) => skill.id === "release-notes");
    expect(editedSkill.description).toBe("Updated description");
    expect(editedSkill.autoinvoke).toBe(false);
    expect(editedSkill.hiddenFromModel).toBe(true);
    expect(JSON.parse(edited.stdout).changes[0].backupPath).toBeDefined();

    const enabled = runCli(sb, ["skill", "edit", "release-notes", "--enable"]);
    expect(enabled.code).toBe(0);
    const enabledSkill = listJson(sb).skills.find((skill: { id: string }) => skill.id === "release-notes");
    expect(enabledSkill.autoinvoke).toBe(true);
    expect(enabledSkill.hiddenFromModel).toBe(false);

    const dryRemove = runCli(sb, ["skill", "remove", "release-notes", "--dry-run", "--no-color"]);
    expect(dryRemove.code).toBe(0);
    expect(dryRemove.stdout).toContain("dry run — nothing was written");
    expect(listJson(sb).skills.some((skill: { id: string }) => skill.id === "release-notes")).toBe(true);

    const removed = runCli(sb, ["skill", "remove", "release-notes", "--json"]);
    expect(removed.code).toBe(0);
    const backupPath = JSON.parse(removed.stdout).changes[0].backupPath;
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(listJson(sb).skills.some((skill: { id: string }) => skill.id === "release-notes")).toBe(false);
  });

  test("skill validation and usage errors", () => {
    const sb = sandbox();
    const missingDesc = runCli(sb, ["skill", "add", "demo"]);
    expect(missingDesc.code).toBe(2);
    expect(missingDesc.stderr).toContain("--description");

    const badId = runCli(sb, ["skill", "add", "Bad_ID", "--description", "x"]);
    expect(badId.code).toBe(1);
    expect(badId.stderr).toContain("Invalid skill ID");

    expect(runCli(sb, ["skill", "add", "demo", "--description", "Demo skill"]).code).toBe(0);
    const duplicate = runCli(sb, ["skill", "add", "demo", "--description", "Again"]);
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain("already exists");

    const noEdit = runCli(sb, ["skill", "edit", "demo"]);
    expect(noEdit.code).toBe(2);
    expect(noEdit.stderr).toContain("requires --name");

    const bodyOnEdit = runCli(sb, ["skill", "edit", "demo", "--body", "nope"]);
    expect(bodyOnEdit.code).toBe(2);
    expect(bodyOnEdit.stderr).toContain("--body is only valid for skill add");

    const globalOnEdit = runCli(sb, ["skill", "edit", "demo", "--global", "--disable"]);
    expect(globalOnEdit.code).toBe(2);
    expect(globalOnEdit.stderr).toContain("--global is only valid for skill add");

    const ghost = runCli(sb, ["skill", "remove", "ghost"]);
    expect(ghost.code).toBe(1);
    expect(ghost.stderr).toContain("not found");
  });

  test("help documents edit commands", () => {
    const sb = sandbox();
    const result = runCli(sb, ["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("loadout mcp add <name>");
    expect(result.stdout).toContain("loadout skill edit <id>");
    expect(result.stdout).toContain("--dry-run");
  });
});

describe("help examples and secret redaction", () => {
  test("help examples run without usage errors", () => {
    const sb = sandbox();
    const mcp = runCli(sb, [
      "mcp",
      "add",
      "local",
      "--dry-run",
      "--",
      "npx",
      "-y",
      "@modelcontextprotocol/server-everything",
    ]);
    expect(mcp.code).toBe(0);
    expect(mcp.stdout).toContain("dry run");
    expect(mcp.stdout).toContain("@modelcontextprotocol/server-everything");

    const skill = runCli(sb, ["skill", "add", "release", "--description", "Prepare release notes", "--dry-run"]);
    expect(skill.code).toBe(0);
    expect(skill.stdout).toContain("dry run");
  });

  test("list, doctor and edit diffs mask URL, command, header and env secrets", () => {
    const sb = sandbox();
    const file = sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          remote: {
            type: "remote",
            url: "https://example.com/mcp?api_key=URLSECRET",
            headers: { Authorization: "Bearer HEADERSECRET" },
          },
          local: {
            type: "local",
            command: ["node", "server.js", "--token", "CMDSECRET"],
            environment: { API_KEY: "ENVSECRET" },
          },
        },
      },
    });
    const secrets = ["URLSECRET", "HEADERSECRET", "CMDSECRET", "ENVSECRET"];

    for (const args of [
      ["list", "--json", "--offline"],
      ["list", "--offline", "--no-color"],
      ["doctor", "--offline", "--no-color", "--all"],
    ]) {
      const result = runCli(sb, args);
      expect([0, 1]).toContain(result.code);
      for (const secret of secrets) expect(result.stdout).not.toContain(secret);
    }

    const disabled = runCli(sb, ["mcp", "disable", "remote", "--no-color"]);
    expect(disabled.code).toBe(0);
    for (const secret of secrets) expect(disabled.stdout).not.toContain(secret);
    expect(disabled.stdout).toContain(`"Authorization": "***"`);

    // Masking only affects output; the config file keeps the real values.
    const raw = fs.readFileSync(file, "utf8");
    for (const secret of secrets) expect(raw).toContain(secret);
  });
});
