import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { fetchMcpTools, parseToolsServers } from "../src/core/runtime.ts";
import { resolvePaths } from "../src/core/paths.ts";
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

describe("parseToolsServers", () => {
  test("normalizes the RPC output shape and drops malformed entries", () => {
    expect(
      parseToolsServers({
        rea: {
          tools: [
            { name: "decompile", description: "Decompile a function" },
            { name: "no-description" },
          ],
        },
        broken: { tools: "nope" },
        other: "bad",
      }),
    ).toEqual({
      rea: {
        tools: [
          { name: "decompile", description: "Decompile a function" },
          { name: "no-description", description: "" },
        ],
      },
    });
    expect(parseToolsServers(undefined)).toEqual({});
    expect(parseToolsServers([])).toEqual({});
  });
});

describe("loadout tools CLI usage", () => {
  function run(args: string[]) {
    const sb = createSandbox();
    try {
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
    } finally {
      sb.cleanup();
    }
  }

  test("validates arguments", () => {
    const extra = run(["tools", "one", "two"]);
    expect(extra.code).toBe(2);
    expect(extra.stderr).toContain('unexpected argument "two"');

    const badOption = run(["tools", "--url", "https://example.com/mcp"]);
    expect(badOption.code).toBe(2);
    expect(badOption.stderr).toContain("not valid for tools");

    const offline = run(["tools", "--offline"]);
    expect(offline.code).toBe(1);
    expect(offline.stderr).toContain("offline");
  });

  test("help mentions tools", () => {
    const help = run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("loadout tools [server]");
  });
});

describe("tools RPC integration", () => {
  test("fetchMcpTools and `loadout tools` read the RPC response through a fake service", async () => {
    const sb = sandbox();
    const password = "test-password";
    fs.writeFileSync(path.join(sb.configDir, "service.json"), JSON.stringify({ password }));
    let mode: "ok" | "unavailable" = "ok";

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname !== "/api/rpc/opencode-loadout/mcpTools" || request.method !== "POST") {
          return new Response("not found", { status: 404 });
        }
        const expected = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
        if (request.headers.get("authorization") !== expected) {
          return Response.json({ message: "unauthorized" }, { status: 401 });
        }
        if (mode === "unavailable") {
          return Response.json(
            { _tag: "RpcError", type: "rpc.unavailable", message: "RPC is unavailable: opencode-loadout" },
            { status: 400 },
          );
        }
        return Response.json({
          output: {
            servers: {
              rea: { tools: [{ name: "decompile", description: "Decompile a function" }] },
              demo: { tools: [{ name: "ping", description: "Ping the server" }] },
            },
          },
        });
      },
    });

    const fakeBin = sb.p("bin", "opencode");
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.writeFileSync(fakeBin, `#!/bin/sh\necho http://127.0.0.1:${server.port}\n`);
    fs.chmodSync(fakeBin, 0o755);

    try {
      const paths = resolvePaths({
        projectDir: sb.projectDir,
        homeDir: sb.homeDir,
        configDir: sb.configDir,
        systemConfigDir: sb.systemConfigDir,
        env: { ...sb.env, OPENCODE_BIN: fakeBin },
      });
      const direct = await fetchMcpTools({ paths, opencodeBin: fakeBin });
      expect(direct.available).toBe(true);
      expect(Object.keys(direct.servers).sort()).toEqual(["demo", "rea"]);

      const run = async (args: string[]) => {
        const env: Record<string, string | undefined> = {
          ...process.env,
          HOME: sb.homeDir,
          XDG_CONFIG_HOME: path.join(sb.homeDir, ".config"),
          LOADOUT_SYSTEM_CONFIG_DIR: sb.systemConfigDir,
          OPENCODE_BIN: fakeBin,
          NO_COLOR: "1",
        };
        const proc = Bun.spawn({
          cmd: [process.execPath, cliPath, "--project", sb.projectDir, ...args],
          cwd: sb.projectDir,
          env,
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { code, stdout, stderr };
      };

      const allJson = await run(["tools", "--json"]);
      expect(allJson.code).toBe(0);
      expect(JSON.parse(allJson.stdout).servers.rea.tools[0].name).toBe("decompile");

      const one = await run(["tools", "rea", "--no-color"]);
      expect(one.code).toBe(0);
      expect(one.stdout).toContain("rea (1)");
      expect(one.stdout).toContain("• decompile — Decompile a function");
      expect(one.stdout).not.toContain("ping");

      const missing = await run(["tools", "ghost"]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain('no tools reported for MCP server "ghost"');

      mode = "unavailable";
      const unavailable = await run(["tools"]);
      expect(unavailable.code).toBe(1);
      expect(unavailable.stderr).toContain("RPC is unavailable: opencode-loadout");
      expect(unavailable.stderr).toContain("opencode service restart");
    } finally {
      server.stop(true);
    }
  });
});
