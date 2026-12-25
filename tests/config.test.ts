import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";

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

describe("config layer discovery", () => {
  test("orders system → global → direct(root→cwd) → .opencode(root→cwd)", () => {
    const sb = sandbox();
    sb.write("system/opencode.json", { layer: "system" });
    sb.write("home/.config/opencode/opencode.json", { layer: "global" });
    sb.write("home/work/opencode.json", { layer: "ancestor-direct" });
    sb.write("home/work/demo/opencode.json", { layer: "project-direct" });
    sb.write("home/work/.opencode/opencode.json", { layer: "ancestor-dotopencode" });
    sb.write("home/work/demo/.opencode/opencode.json", { layer: "project-dotopencode" });

    const layers = discoverLayers(resolvePaths(sandboxPaths(sb)));
    expect(layers.map((layer) => layer.data?.layer)).toEqual([
      "system",
      "global",
      "ancestor-direct",
      "project-direct",
      "ancestor-dotopencode",
      "project-dotopencode",
    ]);
    expect(layers.map((layer) => layer.order)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(layers.map((layer) => layer.kind)).toEqual([
      "system",
      "global",
      "project-direct",
      "project-direct",
      "project-dotopencode",
      "project-dotopencode",
    ]);
  });

  test("a .opencode config overrides a direct config in an ancestor", () => {
    const sb = sandbox();
    sb.write("home/work/opencode.json", { mcp: { servers: { demo: { type: "local", command: ["direct"] } } } });
    sb.write("home/work/.opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["dotopencode"] } } },
    });

    const report = buildReport(sandboxPaths(sb));
    expect(report.mcp).toHaveLength(1);
    expect(report.mcp[0]!.command).toEqual(["dotopencode"]);
    expect(report.mcp[0]!.source.kind).toBe("project-dotopencode");
  });

  test("supports JSONC and prefers .jsonc over .json in the same directory", () => {
    const sb = sandbox();
    sb.write(
      "home/.config/opencode/opencode.jsonc",
      `{
        // comment
        "mcp": { "servers": { "demo": { "type": "local", "command": ["from-jsonc"], }, }, },
      }`,
    );
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { demo: { type: "local", command: ["from-json"] } } },
    });

    const layers = discoverLayers(resolvePaths(sandboxPaths(sb)));
    expect(layers.map((layer) => path.basename(layer.path))).toEqual(["opencode.json", "opencode.jsonc"]);

    const report = buildReport(sandboxPaths(sb));
    expect(report.mcp[0]!.command).toEqual(["from-jsonc"]);
  });

  test("captures parse errors without dropping other layers", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { good: { type: "local", command: ["echo", "ok"] } } },
    });
    sb.write("home/work/demo/opencode.json", `{ "mcp": { "servers": `);

    const report = buildReport(sandboxPaths(sb));
    expect(report.mcp).toHaveLength(1);
    expect(report.mcp[0]!.name).toBe("good");
    const parseDiag = report.diagnostics.find((item) => item.code === "config.parse");
    expect(parseDiag).toBeDefined();
    expect(parseDiag!.level).toBe("error");
    expect(report.summary.errors).toBeGreaterThanOrEqual(1);
    expect(report.layers.some((layer) => layer.error !== undefined)).toBe(true);
  });

  test("rejects a config whose root is not an object", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", `[1, 2, 3]`);
    const layers = discoverLayers(resolvePaths(sandboxPaths(sb)));
    expect(layers[0]!.parseError).toContain("JSON object");
  });

  test("globalOnly keeps only system and global layers", () => {
    const sb = sandbox();
    sb.write("system/opencode.json", { mcp: { servers: { sys: { type: "local", command: ["s"] } } } });
    sb.write("home/.config/opencode/opencode.json", { mcp: { servers: { glob: { type: "local", command: ["g"] } } } });
    sb.write("home/work/demo/.opencode/opencode.json", {
      mcp: { servers: { proj: { type: "local", command: ["p"] } } },
    });

    const layers = discoverLayers(resolvePaths(sandboxPaths(sb)), { globalOnly: true });
    expect(layers.map((layer) => layer.scope)).toEqual(["system", "global"]);
    const report = buildReport({ ...sandboxPaths(sb), globalOnly: true });
    expect(report.mcp.map((server) => server.name)).toEqual(["glob", "sys"]);
  });
});
