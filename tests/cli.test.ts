import { afterEach, describe, expect, test } from "bun:test";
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

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(sb: Sandbox, args: string[], extraEnv: Record<string, string> = {}): CliResult {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: sb.homeDir,
    XDG_CONFIG_HOME: path.join(sb.homeDir, ".config"),
    LOADOUT_SYSTEM_CONFIG_DIR: sb.systemConfigDir,
    NO_COLOR: "1",
    LOADOUT_TEST_UNSET_VAR: undefined,
    ...extraEnv,
  };
  const result = Bun.spawnSync({
    cmd: [process.execPath, cliPath, ...args],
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

function writeBasicFixture(sb: Sandbox): void {
  sb.write("home/.config/opencode/opencode.json", {
    mcp: {
      servers: {
        good: {
          type: "local",
          command: ["npx", "-y", "good-mcp"],
          environment: { TOKEN: "{env:LOADOUT_TEST_UNSET_VAR}", LOG_LEVEL: "debug" },
        },
        off: { type: "local", command: ["echo", "off"], disabled: true },
      },
    },
  });
  sb.write("home/work/demo/.opencode/opencode.json", {
    mcp: { servers: { oops: { type: "remote" } } },
  });
  sb.write(
    "home/work/demo/.opencode/skills/demo/SKILL.md",
    "---\nname: Demo Skill\ndescription: A demo skill for the CLI\n---\n\n# Demo\n",
  );
}

describe("loadout list", () => {
  test("--json returns the sanitized inventory", () => {
    const sb = sandbox();
    writeBasicFixture(sb);
    const result = runCli(sb, ["list", "--json", "--offline", "--project", sb.projectDir]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");

    const data = JSON.parse(result.stdout);
    expect(data.project).toBe(sb.projectDir);
    expect(data.runtime).toEqual({ available: false, reason: "offline", servers: [], skillCount: null });

    expect(data.config.layers).toHaveLength(2);
    expect(data.config.layers[0]).toMatchObject({ path: sb.p("home/.config/opencode/opencode.json"), scope: "global", kind: "global", order: 0 });
    expect(data.config.layers[1]).toMatchObject({ path: sb.p("home/work/demo/.opencode/opencode.json"), scope: "project", kind: "project-dotopencode", order: 1 });

    expect(data.mcp.map((server: { name: string }) => server.name)).toEqual(["good", "off", "oops"]);
    const good = data.mcp.find((server: { name: string }) => server.name === "good");
    expect(good.environment).toEqual([
      {
        key: "TOKEN",
        display: "{env:LOADOUT_TEST_UNSET_VAR}",
        refs: ["LOADOUT_TEST_UNSET_VAR"],
        unsetRefs: ["LOADOUT_TEST_UNSET_VAR"],
        literal: false,
        looksSensitive: false,
      },
      { key: "LOG_LEVEL", display: "***", refs: [], unsetRefs: [], literal: true, looksSensitive: false },
    ]);
    expect(result.stdout).not.toContain("debug");

    expect(data.skills).toHaveLength(1);
    expect(data.skills[0]).toMatchObject({
      id: "demo",
      name: "Demo Skill",
      description: "A demo skill for the CLI",
      scope: "project",
      origin: "opencode",
      format: "dir",
    });
  });

  test("topics filter both human and JSON output", () => {
    const sb = sandbox();
    writeBasicFixture(sb);

    const mcpJson = JSON.parse(runCli(sb, ["list", "mcp", "--json", "--offline"]).stdout);
    expect(mcpJson.mcp).toHaveLength(3);
    expect(mcpJson.skills).toBeUndefined();

    const skillsJson = JSON.parse(runCli(sb, ["list", "skills", "--json", "--offline"]).stdout);
    expect(skillsJson.skills).toHaveLength(1);
    expect(skillsJson.mcp).toBeUndefined();

    const mcpHuman = runCli(sb, ["list", "mcp", "--offline", "--no-color"]).stdout;
    expect(mcpHuman).toContain("MCP servers (3)");
    expect(mcpHuman).not.toContain("Skills (");

    const skillsHuman = runCli(sb, ["list", "skills", "--offline", "--no-color"]).stdout;
    expect(skillsHuman).toContain("Skills (1)");
    expect(skillsHuman).toContain("demo");
    expect(skillsHuman).toContain("A demo skill for the CLI");
    expect(skillsHuman).not.toContain("MCP servers");
  });

  test("human output includes command details, masked env values and runtime state", () => {
    const sb = sandbox();
    writeBasicFixture(sb);
    const result = runCli(sb, ["list", "--offline", "--no-color"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("OpenCode loadout");
    expect(result.stdout).toContain("runtime:");
    expect(result.stdout).toContain("skipped (--offline)");
    expect(result.stdout).toContain("MCP servers (3)");
    expect(result.stdout).toContain("disabled");
    expect(result.stdout).toContain("$ npx -y good-mcp");
    expect(result.stdout).toContain("env TOKEN={env:LOADOUT_TEST_UNSET_VAR} (unset), LOG_LEVEL=***");
    expect(result.stdout).toContain("Skills (1)");
    expect(result.stdout).not.toContain("debug");
    expect(result.stdout).not.toContain("\x1b[");
  });

  test("--global ignores project layers, MCP servers and skills", () => {
    const sb = sandbox();
    writeBasicFixture(sb);
    const data = JSON.parse(runCli(sb, ["list", "--json", "--offline", "--global"]).stdout);
    expect(data.config.layers.map((layer: { scope: string }) => layer.scope)).toEqual(["global"]);
    expect(data.mcp.map((server: { name: string }) => server.name)).toEqual(["good", "off"]);
    expect(data.skills).toEqual([]);
  });

  test("bare invocation defaults to list", () => {
    const sb = sandbox();
    writeBasicFixture(sb);
    const result = runCli(sb, ["--offline", "--no-color"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("OpenCode loadout");
    expect(result.stdout).toContain("MCP servers (3)");
  });
});

describe("loadout doctor", () => {
  test("reports errors/warnings, hides info in human output, and exits 1 on errors", () => {
    const sb = sandbox();
    writeBasicFixture(sb);

    const json = runCli(sb, ["doctor", "--json", "--offline", "--project", sb.projectDir]);
    expect(json.code).toBe(1);
    const data = JSON.parse(json.stdout);
    expect(data.summary).toEqual({ errors: 1, warnings: 1, info: 1 });
    expect(data.diagnostics.map((item: { code: string }) => item.code)).toEqual([
      "mcp.url.invalid",
      "mcp.env.unset",
      "mcp.disabled",
    ]);

    const human = runCli(sb, ["doctor", "--offline", "--no-color", "--project", sb.projectDir]);
    expect(human.code).toBe(1);
    expect(human.stdout).toContain("mcp.url.invalid");
    expect(human.stdout).toContain("mcp.env.unset");
    expect(human.stdout).not.toContain("mcp.disabled");
    expect(human.stdout).toContain("1 info diagnostics hidden — pass --all to show them");
    expect(human.stdout).toContain("1 error · 1 warning · 1 info");

    const withAll = runCli(sb, ["doctor", "--offline", "--no-color", "--all", "--project", sb.projectDir]);
    expect(withAll.code).toBe(1);
    expect(withAll.stdout).toContain("mcp.disabled");
    expect(withAll.stdout).not.toContain("diagnostics hidden");
  });

  test("warnings pass by default and fail with --strict", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          good: { type: "local", command: ["echo", "hi"], environment: { TOKEN: "{env:LOADOUT_TEST_UNSET_VAR}" } },
        },
      },
    });

    const normal = runCli(sb, ["doctor", "--offline", "--no-color"]);
    expect(normal.code).toBe(0);
    expect(normal.stdout).toContain("0 errors · 1 warning · 0 info");
    expect(normal.stdout).toContain("mcp.env.unset");

    const strict = runCli(sb, ["doctor", "--strict", "--offline", "--no-color"]);
    expect(strict.code).toBe(1);

    const strictJson = runCli(sb, ["doctor", "--strict", "--json", "--offline"]);
    expect(strictJson.code).toBe(1);
    expect(JSON.parse(strictJson.stdout).summary).toEqual({ errors: 0, warnings: 1, info: 0 });
  });

  test("clean fixture reports no issues", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { good: { type: "local", command: ["echo", "hi"] } } },
    });
    sb.write("home/work/demo/.opencode/skills/demo/SKILL.md", "---\ndescription: Fine skill\n---\n");

    const human = runCli(sb, ["doctor", "--offline", "--no-color"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("No issues found.");
    expect(human.stdout).toContain("0 errors · 0 warnings · 0 info");
    expect(human.stdout).not.toContain("diagnostics hidden");

    const json = runCli(sb, ["doctor", "--json", "--offline"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout).diagnostics).toEqual([]);
  });

  test("info-only findings stay hidden in human output unless --all", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { off: { type: "local", command: ["echo", "off"], disabled: true } } },
    });

    const human = runCli(sb, ["doctor", "--offline", "--no-color"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("No issues found.");
    expect(human.stdout).toContain("1 info diagnostics hidden — pass --all to show them");
    expect(human.stdout).not.toContain("mcp.disabled");

    const all = runCli(sb, ["doctor", "--offline", "--no-color", "--all"]);
    expect(all.stdout).toContain("mcp.disabled");
    expect(all.stdout).not.toContain("diagnostics hidden");

    const json = runCli(sb, ["doctor", "--json", "--offline"]);
    expect(JSON.parse(json.stdout).diagnostics[0].code).toBe("mcp.disabled");
  });

  test("--global ignores project errors", () => {
    const sb = sandbox();
    writeBasicFixture(sb);
    const result = runCli(sb, ["doctor", "--global", "--offline", "--no-color"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("mcp.env.unset");
    expect(result.stdout).not.toContain("mcp.url.invalid");
  });
});

describe("usage, help and version", () => {
  test("--help prints usage and exits 0", () => {
    const sb = sandbox();
    const result = runCli(sb, ["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage");
    expect(result.stdout).toContain("loadout doctor");
    expect(result.stdout).toContain("--offline");
  });

  test("--version prints the package version", () => {
    const sb = sandbox();
    const result = runCli(sb, ["--version"]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("invalid usage exits 2 with a message on stderr", () => {
    const sb = sandbox();
    const unknownFlag = runCli(sb, ["--bogus"]);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toContain('unknown option "--bogus"');
    expect(unknownFlag.stdout).toBe("");

    const badTopic = runCli(sb, ["list", "nope"]);
    expect(badTopic.code).toBe(2);
    expect(badTopic.stderr).toContain('unknown list topic "nope"');

    const missingProject = runCli(sb, ["list", "--project"]);
    expect(missingProject.code).toBe(2);
    expect(missingProject.stderr).toContain("--project requires a value");

    const unknownCommand = runCli(sb, ["frobnicate"]);
    expect(unknownCommand.code).toBe(2);
    expect(unknownCommand.stderr).toContain('unknown command "frobnicate"');
  });
});
