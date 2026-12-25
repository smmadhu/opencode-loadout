import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { BackupError, listBackups, restoreBackup } from "../src/core/backups.ts";
import { editSkill, removeSkill, setMcpDisabled } from "../src/core/edit.ts";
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

describe("backup manifest, list and restore", () => {
  test("records config backups and restores them reversibly", () => {
    const sb = sandbox();
    const configFile = sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["echo", "hi"] } } },
    });
    const original = fs.readFileSync(configFile, "utf8");

    const disabled = setMcpDisabled({ ...sandboxPaths(sb), name: "demo", disabled: true });
    expect(disabled.changes[0]!.backupPath).toBeDefined();

    const backups = listBackups(sandboxPaths(sb));
    expect(backups).toHaveLength(1);
    const entry = backups[0]!;
    expect(entry.kind).toBe("config");
    expect(entry.target).toBe(configFile);
    expect(entry.backupPath).toBe(disabled.changes[0]!.backupPath!);
    expect(entry.label).toBe("mcp:demo");
    expect(entry.summary).toContain("Disabled MCP server");

    // Dry-run reports the diff without writing.
    const preview = restoreBackup({ ...sandboxPaths(sb), id: entry.id, dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.summary).toContain("Would restore backup");
    expect(preview.diff.some((line) => line.startsWith("-") && line.includes('"disabled": true'))).toBe(true);
    expect(fs.readFileSync(configFile, "utf8")).toContain(`"disabled": true`);
    expect(listBackups(sandboxPaths(sb))).toHaveLength(1);

    const restored = restoreBackup({ ...sandboxPaths(sb), id: entry.id });
    expect(restored.summary).toContain("Restored backup");
    expect(fs.readFileSync(configFile, "utf8")).toBe(original);
    expect(restored.backupPath).toBeDefined();
    expect(fs.readFileSync(restored.backupPath!, "utf8")).toContain(`"disabled": true`);

    // The pre-restore snapshot is itself a backup (undo is reversible).
    const after = listBackups(sandboxPaths(sb));
    expect(after).toHaveLength(2);
    expect(after[0]!.summary).toContain("Backup before restoring");
    const again = restoreBackup({ ...sandboxPaths(sb) });
    expect(again.entry.id).toBe(after[0]!.id);
    expect(fs.readFileSync(configFile, "utf8")).toContain(`"disabled": true`);
  });

  test("restores edited and removed skill files and directories", () => {
    const sb = sandbox();
    const dir = sb.p("home/work/demo/.opencode/skills/release");
    sb.write(
      "home/work/demo/.opencode/skills/release/SKILL.md",
      skillDoc("description: Old description", "# Old body\n"),
    );
    sb.write("home/work/demo/.opencode/skills/release/extra.md", "keep me\n");

    editSkill({ ...sandboxPaths(sb), id: "release", description: "New description" });
    let backups = listBackups(sandboxPaths(sb));
    expect(backups[0]).toMatchObject({
      kind: "skill-file",
      target: path.join(dir, "SKILL.md"),
      label: "skill:release",
    });
    const editPreview = restoreBackup({ ...sandboxPaths(sb), id: backups[0]!.id, dryRun: true });
    expect(editPreview.diff.join("\n")).toContain("- description: New description");
    restoreBackup({ ...sandboxPaths(sb), id: backups[0]!.id });
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toContain("Old description");

    // Remove the directory skill, then restore it including extra files.
    removeSkill({ ...sandboxPaths(sb), id: "release" });
    expect(fs.existsSync(dir)).toBe(false);
    backups = listBackups(sandboxPaths(sb));
    const removal = backups[0]!;
    expect(removal.kind).toBe("skill-dir");
    expect(removal.target).toBe(dir);

    const removePreview = restoreBackup({ ...sandboxPaths(sb), id: removal.id, dryRun: true });
    expect(removePreview.diff).toContain("+ SKILL.md");
    expect(removePreview.diff).toContain("+ extra.md");

    restoreBackup({ ...sandboxPaths(sb), id: removal.id });
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toContain("Old description");
    expect(fs.readFileSync(path.join(dir, "extra.md"), "utf8")).toBe("keep me\n");
  });

  test("discovers legacy config backups and redacts secrets in restore diffs", () => {
    const sb = sandbox();
    const configFile = sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          demo: {
            type: "remote",
            url: "https://example.com/mcp?api_key=URLSECRET",
            headers: { Authorization: "Bearer HEADERSECRET" },
          },
        },
      },
    });
    const backup = `${configFile}.loadout-bak.2026-01-01T00-00-00-000Z`;
    fs.copyFileSync(configFile, backup);
    // Current file has changed since the legacy backup was taken.
    setMcpDisabled({ ...sandboxPaths(sb), name: "demo", disabled: true });

    const legacy = listBackups(sandboxPaths(sb)).find((entry) => entry.backupPath === backup);
    expect(legacy).toBeDefined();
    expect(legacy!.kind).toBe("config");
    expect(legacy!.target).toBe(configFile);

    const preview = restoreBackup({ ...sandboxPaths(sb), id: legacy!.id, dryRun: true });
    const diff = preview.diff.join("\n");
    expect(diff).toContain("disabled");
    for (const secret of ["URLSECRET", "HEADERSECRET"]) expect(diff).not.toContain(secret);
  });


  test("project-scoped backups do not leak into another project's list or latest undo", () => {
    const sb = sandbox();
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["echo", "hi"] } } },
    });
    setMcpDisabled({ ...sandboxPaths(sb), name: "demo", disabled: true });
    const entry = listBackups(sandboxPaths(sb))[0]!;
    expect(entry.projectDir).toBe(sb.projectDir);

    const otherProject = sb.p("home/work/other");
    fs.mkdirSync(otherProject, { recursive: true });
    const other = { ...sandboxPaths(sb), projectDir: otherProject };
    expect(listBackups(other)).toEqual([]);
    expect(() => restoreBackup(other)).toThrow(BackupError);

    // Explicit id still restores across projects.
    const restored = restoreBackup({ ...other, id: entry.id });
    expect(restored.summary).toContain("Restored backup");
    expect(fs.readFileSync(sb.p("home/work/demo/.opencode/opencode.json"), "utf8")).not.toContain(`"disabled"`);
  });

  test("errors on unknown or missing backups", () => {
    const sb = sandbox();
    expect(() => restoreBackup({ ...sandboxPaths(sb) })).toThrow(BackupError);
    expect(() => restoreBackup({ ...sandboxPaths(sb), id: "ghost" })).toThrow(/was not found/);

    const configFile = sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["echo", "hi"] } } },
    });
    setMcpDisabled({ ...sandboxPaths(sb), name: "demo", disabled: true });
    const entry = listBackups(sandboxPaths(sb))[0]!;
    fs.rmSync(entry.backupPath);
    expect(() => restoreBackup({ ...sandboxPaths(sb), id: entry.id })).toThrow(/no longer exists/);
    expect(fs.readFileSync(configFile, "utf8")).toContain(`"disabled": true`);
  });
});

describe("loadout backups CLI", () => {
  test("lists, previews and restores backups in human and JSON output", () => {
    const sb = sandbox();
    const configFile = sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["echo", "hi"] } } },
    });

    const empty = runCli(sb, ["backups", "--json"]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout).backups).toEqual([]);
    expect(runCli(sb, ["backups"]).stdout).toContain("none found");
    expect(runCli(sb, ["backups", "restore"]).code).toBe(1);

    setMcpDisabled({ ...sandboxPaths(sb), name: "demo", disabled: true });
    const list = runCli(sb, ["backups", "list", "--json"]);
    expect(list.code).toBe(0);
    const entries = JSON.parse(list.stdout).backups;
    expect(entries).toHaveLength(1);
    expect(entries[0].target).toBe(configFile);

    const human = runCli(sb, ["backups", "--no-color"]);
    expect(human.stdout).toContain("Backups (1)");
    expect(human.stdout).toContain("mcp:demo");
    expect(human.stdout).toContain(configFile);

    const dry = runCli(sb, ["backups", "restore", entries[0].id, "--dry-run", "--no-color"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("Would restore backup");
    expect(dry.stdout).toContain("dry run — nothing was written");
    expect(fs.readFileSync(configFile, "utf8")).toContain(`"disabled": true`);

    const restore = runCli(sb, ["backups", "restore", entries[0].id, "--json"]);
    expect(restore.code).toBe(0);
    const data = JSON.parse(restore.stdout);
    expect(data.summary).toContain("Restored backup");
    expect(fs.readFileSync(configFile, "utf8")).not.toContain(`"disabled"`);

    // Undo alias restores the newest backup (the pre-restore snapshot).
    const undo = runCli(sb, ["backups", "undo"]);
    expect(undo.code).toBe(0);
    expect(undo.stdout).toContain("Restored backup");
    expect(fs.readFileSync(configFile, "utf8")).toContain(`"disabled": true`);

    const unknown = runCli(sb, ["backups", "restore", "ghost"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('Backup "ghost" was not found');
  });

  test("validates arguments and documents backups in help", () => {
    const sb = sandbox();
    const badAction = runCli(sb, ["backups", "oops"]);
    expect(badAction.code).toBe(2);
    expect(badAction.stderr).toContain("unknown backups action");

    const listArg = runCli(sb, ["backups", "list", "extra"]);
    expect(listArg.code).toBe(2);
    expect(listArg.stderr).toContain("unexpected argument");

    const undoArg = runCli(sb, ["backups", "undo", "abc"]);
    expect(undoArg.code).toBe(2);
    expect(undoArg.stderr).toContain("does not take a backup id");

    const badOption = runCli(sb, ["backups", "--url", "https://example.com/mcp"]);
    expect(badOption.code).toBe(2);
    expect(badOption.stderr).toContain("not valid for backups");

    const help = runCli(sb, ["--help"]);
    expect(help.stdout).toContain("loadout backups [list]");
    expect(help.stdout).toContain("loadout backups restore [id]");
    expect(help.stdout).toContain("loadout backups undo");
  });
});
