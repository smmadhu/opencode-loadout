import { afterEach, describe, expect, test } from "bun:test";

import { buildMcpInventory } from "../src/core/mcp.ts";
import { discoverLayers } from "../src/core/config.ts";
import { resolvePaths } from "../src/core/paths.ts";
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

describe("MCP inventory and merge", () => {
  test("a higher-precedence definition replaces the whole server object", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          shared: {
            type: "local",
            command: ["npx", "old"],
            environment: { OLD: "1" },
            disabled: true,
          },
          localonly: { type: "local", command: ["echo", "hi"] },
        },
      },
    });
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { shared: { type: "remote", url: "https://example.com/mcp" } } },
    });

    const report = buildReport(sandboxPaths(sb));
    expect(report.mcp.map((server) => server.name)).toEqual(["localonly", "shared"]);

    const shared = report.mcp.find((server) => server.name === "shared")!;
    expect(shared.type).toBe("remote");
    expect(shared.url).toBe("https://example.com/mcp");
    expect(shared.command).toBeUndefined();
    expect(shared.environment).toEqual([]);
    expect(shared.disabled).toBe(false);
    expect(shared.source.scope).toBe("project");
    expect(shared.source.kind).toBe("project-dotopencode");
    expect(shared.overridden).toHaveLength(1);
    expect(shared.overridden[0]!.scope).toBe("global");

    const overridden = report.diagnostics.find((item) => item.code === "mcp.overridden");
    expect(overridden).toBeDefined();
    expect(overridden!.level).toBe("info");
    expect(overridden!.message).toContain("replaces the whole server object");
  });

  test("normalizes optional fields", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          local: {
            type: "local",
            command: ["node", "server.js"],
            cwd: ".",
            codemode: false,
            timeout: { startup: 45000, catalog: 30000 },
            protocol: "legacy",
            pool: true,
          },
          remote: {
            type: "remote",
            url: "https://mcp.example.com/mcp",
            oauth: false,
            headers: { Authorization: "Bearer {env:MCP_TOKEN}" },
          },
        },
      },
    });

    const report = buildReport(sandboxPaths(sb));
    const local = report.mcp.find((server) => server.name === "local")!;
    expect(local.cwd).toBe(".");
    expect(local.codemode).toBe(false);
    expect(local.timeout).toEqual({ startup: 45000, catalog: 30000 });
    expect(local.protocol).toBe("legacy");
    expect(local.pool).toBe(true);
    expect(local.oauth).toEqual({ enabled: true, entries: [] });

    const remote = report.mcp.find((server) => server.name === "remote")!;
    expect(remote.oauth).toEqual({ enabled: false, entries: [] });
    expect(remote.headers).toHaveLength(1);
    expect(remote.headers[0]!.key).toBe("Authorization");
    expect(remote.headers[0]!.refs).toEqual(["MCP_TOKEN"]);
    expect(remote.headers[0]!.display).toBe("*** (+ {env:MCP_TOKEN})");
    expect(remote.headers[0]!.literal).toBe(true);
    expect(remote.headers[0]!.looksSensitive).toBe(true);
  });

  test("masks literal credentials and tracks env references", () => {
    const sb = sandbox();
    sb.env = { API_KEY: "the-real-value" };
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          demo: {
            type: "local",
            command: ["npx", "demo"],
            environment: {
              API_KEY: "{env:API_KEY}",
              MISSING: "{env:NOT_SET}",
              LITERAL_SECRET: "hunter2",
              LOG_LEVEL: "debug",
              MIXED: "prefix-{env:API_KEY}",
            },
            oauth: { client_id: "client-123", client_secret: "{env:OAUTH_SECRET}" },
          },
        },
      },
    });

    const report = buildReport(sandboxPaths(sb));
    const demo = report.mcp[0]!;
    const byKey = new Map(demo.environment.map((entry) => [entry.key, entry]));

    expect(byKey.get("API_KEY")).toEqual({
      key: "API_KEY",
      display: "{env:API_KEY}",
      refs: ["API_KEY"],
      unsetRefs: [],
      literal: false,
      looksSensitive: false,
    });
    expect(byKey.get("MISSING")!.unsetRefs).toEqual(["NOT_SET"]);
    expect(byKey.get("LITERAL_SECRET")).toMatchObject({
      display: "***",
      literal: true,
      looksSensitive: true,
    });
    expect(byKey.get("LOG_LEVEL")).toMatchObject({ display: "***", literal: true, looksSensitive: false });
    expect(byKey.get("MIXED")).toMatchObject({
      display: "*** (+ {env:API_KEY})",
      refs: ["API_KEY"],
      literal: true,
    });

    expect(demo.oauth.entries.map((entry) => [entry.key, entry.display])).toEqual([
      ["client_id", "***"],
      ["client_secret", "{env:OAUTH_SECRET}"],
    ]);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("the-real-value");
    expect(serialized).not.toContain("client-123");
    expect(serialized).not.toContain("prefix-");

    const codes = report.diagnostics.map((item) => item.code);
    expect(codes).toContain("mcp.env.unset");
    expect(codes.filter((code) => code === "mcp.env.unset")).toHaveLength(2); // MISSING + oauth.client_secret
    expect(codes).toContain("mcp.secret.literal");
  });

  test("detects V1-format definitions directly under mcp", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        old: { type: "local", command: ["legacy"] },
        shared: { type: "local", command: ["legacy-shared"] },
        servers: { shared: { type: "local", command: ["v2-shared"] } },
      },
    });

    const report = buildReport(sandboxPaths(sb));
    const old = report.mcp.find((server) => server.name === "old")!;
    expect(old.legacyFormat).toBe(true);
    expect(old.command).toEqual(["legacy"]);

    const shared = report.mcp.find((server) => server.name === "shared")!;
    expect(shared.legacyFormat).toBe(false);
    expect(shared.command).toEqual(["v2-shared"]);
    expect(shared.overridden).toEqual([]);

    const legacyDiags = report.diagnostics.filter((item) => item.code === "mcp.legacy-v1");
    expect(legacyDiags).toHaveLength(1);
    expect(legacyDiags[0]!.entity).toBe("old");
    expect(legacyDiags[0]!.level).toBe("warn");
  });

  test("reports malformed definitions as errors without crashing", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          notAnObject: "nope",
          missingType: { command: ["x"] },
          localNoCommand: { type: "local" },
          localEmptyCommand: { type: "local", command: [] },
          localBadCommand: { type: "local", command: "npx demo" },
          remoteNoUrl: { type: "remote" },
          remoteBadUrl: { type: "remote", url: "not a url" },
          remoteWrongScheme: { type: "remote", url: "ftp://example.com/mcp" },
          badTimeout: { type: "local", command: ["x"], timeout: -1 },
          badTimeoutKey: { type: "local", command: ["x"], timeout: { startup: 100, bogus: 5 } },
          badProtocol: { type: "local", command: ["x"], protocol: "future" },
        },
      },
    });
    sb.write("system/opencode.json", { mcp: "not-an-object" });

    const report = buildReport(sandboxPaths(sb));
    const errorsByEntity = new Map<string, string[]>();
    for (const diagnostic of report.diagnostics) {
      if (diagnostic.level !== "error" || !diagnostic.entity) continue;
      const list = errorsByEntity.get(diagnostic.entity) ?? [];
      list.push(diagnostic.code);
      errorsByEntity.set(diagnostic.entity, list);
    }

    expect(errorsByEntity.get("missingType")).toEqual(["mcp.type.invalid"]);
    expect(errorsByEntity.get("localNoCommand")).toEqual(["mcp.command.missing"]);
    expect(errorsByEntity.get("localEmptyCommand")).toEqual(["mcp.command.missing"]);
    expect(errorsByEntity.get("localBadCommand")).toEqual(["mcp.command.invalid"]);
    expect(errorsByEntity.get("remoteNoUrl")).toEqual(["mcp.url.invalid"]);
    expect(errorsByEntity.get("remoteBadUrl")).toEqual(["mcp.url.invalid"]);
    expect(errorsByEntity.get("remoteWrongScheme")).toEqual(["mcp.url.invalid"]);
    expect(errorsByEntity.get("notAnObject")).toEqual(["mcp.invalid"]);
    expect(report.diagnostics.some((item) => item.code === "mcp.invalid" && item.level === "error")).toBe(true);

    const warns = report.diagnostics.filter((item) => item.level === "warn").map((item) => item.entity);
    expect(warns).toContain("badTimeout");
    expect(warns).toContain("badTimeoutKey");
    expect(warns).toContain("badProtocol");

    // Unsupported entries are still listed, flagged as unknown type.
    const missingType = report.mcp.find((server) => server.name === "missingType")!;
    expect(missingType.type).toBe("unknown");
  });

  test("mcp.servers that is not an object is an error", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", { mcp: { servers: ["a"] } });
    const paths = resolvePaths(sandboxPaths(sb));
    const inventory = buildMcpInventory(discoverLayers(paths), sb.env);
    expect(inventory.servers).toEqual([]);
    expect(inventory.diagnostics.some((item) => item.code === "mcp.invalid")).toBe(true);
  });
});
