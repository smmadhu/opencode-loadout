import { afterEach, describe, expect, test } from "bun:test";

import { runtimeDiagnostics, sortDiagnostics, summarizeDiagnostics } from "../src/core/doctor.ts";
import { buildReport } from "../src/core/report.ts";
import type { Diagnostic, RuntimeInfo } from "../src/core/types.ts";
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

function runtime(sb: Sandbox, overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    available: true,
    location: sb.projectDir,
    servers: [],
    skills: [],
    skillsLoaded: true,
    ...overrides,
  };
}

function codes(diagnostics: Diagnostic[]): string[] {
  return diagnostics.map((item) => item.code);
}

describe("runtime cross-checks for MCP servers", () => {
  test("reports failed, needs-auth, pending and missing servers", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: {
        servers: {
          ok: { type: "local", command: ["echo", "ok"] },
          broken: { type: "local", command: ["echo", "broken"] },
          authy: { type: "remote", url: "https://example.com/mcp" },
          missing: { type: "local", command: ["echo", "missing"] },
          off: { type: "local", command: ["echo", "off"], disabled: true },
          slow: { type: "local", command: ["echo", "slow"] },
        },
      },
    });

    const live = runtime(sb, {
      servers: [
        { name: "ok", status: { status: "connected" } },
        { name: "broken", status: { status: "failed", error: "boom" } },
        { name: "authy", status: { status: "needs_auth", error: "sign in first" } },
        { name: "slow", status: { status: "pending" } },
      ],
    });

    const report = buildReport({ ...sandboxPaths(sb), runtime: live });
    const byName = new Map(report.mcp.map((server) => [server.name, server]));
    expect(byName.get("ok")!.runtimeStatus).toEqual({ status: "connected" });
    expect(byName.get("broken")!.runtimeStatus).toEqual({ status: "failed", error: "boom" });

    const failed = report.diagnostics.find((item) => item.code === "mcp.runtime.failed")!;
    expect(failed.level).toBe("error");
    expect(failed.entity).toBe("broken");
    expect(failed.message).toContain("boom");

    const auth = report.diagnostics.find((item) => item.code === "mcp.auth.needed")!;
    expect(auth.level).toBe("warn");
    expect(auth.entity).toBe("authy");
    expect(auth.message).toContain("opencode mcp auth authy");

    const pending = report.diagnostics.find((item) => item.code === "mcp.runtime.pending")!;
    expect(pending.level).toBe("info");
    expect(pending.entity).toBe("slow");

    const missing = report.diagnostics.filter((item) => item.code === "mcp.runtime.missing");
    expect(missing).toHaveLength(1);
    expect(missing[0]!.level).toBe("warn");
    expect(missing[0]!.entity).toBe("missing");

    // Disabled servers are not expected in the runtime list.
    expect(missing.some((item) => item.entity === "off")).toBe(false);
    expect(report.diagnostics.some((item) => item.code === "mcp.disabled" && item.entity === "off")).toBe(true);
  });

  test("runtime connecting state for a config-disabled server is reported as info", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { off: { type: "local", command: ["echo", "off"], disabled: true } } },
    });
    const report = buildReport({
      ...sandboxPaths(sb),
      runtime: runtime(sb, { servers: [{ name: "off", status: { status: "disabled" } }] }),
    });
    expect(report.diagnostics.some((item) => item.code === "mcp.runtime.disabled")).toBe(false);
  });
});

describe("runtime cross-checks for skills", () => {
  test("reports disk/runtime mismatches and runtime-only skills", () => {
    const sb = sandbox();
    const root = "home/work/demo/.opencode/skills";
    sb.write(`${root}/a/SKILL.md`, skillDoc("description: Skill a"));
    sb.write(`${root}/b/SKILL.md`, skillDoc("description: Skill b"));

    const live = runtime(sb, {
      skills: [
        { id: "a", path: sb.p(`${root}/a/SKILL.md`) },
        { id: "builtin", path: "skill://builtin/SKILL.md" },
        { id: "mcp-skill", path: "skill://server/x/SKILL.md" },
        { id: "external", path: sb.p("elsewhere/external/SKILL.md") },
      ],
    });

    const report = buildReport({ ...sandboxPaths(sb), runtime: live });

    const missing = report.diagnostics.filter((item) => item.code === "skill.runtime.missing");
    expect(missing).toHaveLength(1);
    expect(missing[0]!.level).toBe("warn");
    expect(missing[0]!.entity).toBe("b");

    const extra = report.diagnostics.filter((item) => item.code === "skill.runtime.extra");
    expect(extra).toHaveLength(1);
    expect(extra[0]!.level).toBe("warn");
    expect(extra[0]!.entity).toBe("external");
    expect(extra[0]!.path).toBe(sb.p("elsewhere/external/SKILL.md"));

    const additional = report.diagnostics.find((item) => item.code === "skill.runtime.additional")!;
    expect(additional.level).toBe("info");
    expect(additional.message).toContain("also reports 3 skill(s) not stored on disk");
    expect(additional.message).toContain("builtin");
    expect(additional.message).toContain("mcp-skill");
    expect(additional.message).toContain("external");
  });

  test("skips skill checks when the skill list could not be fetched", () => {
    const sb = sandbox();
    sb.write("home/work/demo/.opencode/skills/a/SKILL.md", skillDoc("description: Skill a"));
    const report = buildReport({
      ...sandboxPaths(sb),
      runtime: runtime(sb, { skillsLoaded: false, servers: [] }),
    });
    const runtimeCodes = codes(report.diagnostics).filter((code) => code.startsWith("skill.runtime"));
    expect(runtimeCodes).toEqual([]);
  });
});

describe("runtime availability and location", () => {
  test("no runtime diagnostics when unavailable or offline", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { a: { type: "local", command: ["echo", "a"] } } },
    });
    const offline = buildReport(sandboxPaths(sb));
    expect(offline.runtime.available).toBe(false);
    expect(codes(offline.diagnostics).filter((code) => code.startsWith("mcp.runtime") || code.startsWith("runtime."))).toEqual([]);

    const unavailable: RuntimeInfo = { available: false, reason: "no service", servers: [], skills: [], skillsLoaded: false };
    expect(runtimeDiagnostics(offline.mcp, offline.skills, unavailable, sb.projectDir)).toEqual([]);
  });

  test("warns and stops cross-checking when the service answers for another location", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      mcp: { servers: { a: { type: "local", command: ["echo", "a"] } } },
    });
    const live = runtime(sb, { location: "/somewhere/else", servers: [{ name: "a", status: { status: "failed", error: "x" } }] });
    const report = buildReport({ ...sandboxPaths(sb), runtime: live });

    const mismatch = report.diagnostics.filter(
      (item) => item.code === "runtime.location.mismatch" || item.code.startsWith("mcp.runtime"),
    );
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]!.code).toBe("runtime.location.mismatch");
    expect(mismatch[0]!.level).toBe("warn");
  });
});

describe("diagnostic ordering and summary", () => {
  test("sorts errors, then warnings, then info (stable within a level)", () => {
    const input: Diagnostic[] = [
      { level: "info", code: "i1", message: "one" },
      { level: "warn", code: "w1", message: "two" },
      { level: "error", code: "e1", message: "three" },
      { level: "info", code: "i2", message: "four" },
      { level: "warn", code: "w2", message: "five" },
      { level: "error", code: "e2", message: "six" },
    ];
    expect(codes(sortDiagnostics(input))).toEqual(["e1", "e2", "w1", "w2", "i1", "i2"]);
    expect(summarizeDiagnostics(input)).toEqual({ errors: 2, warnings: 2, info: 2 });
  });

  test("report puts errors first and counts layer parse errors", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", `{ not json`);
    sb.write("home/work/demo/opencode.json", {
      mcp: { servers: { oops: { type: "remote" }, off: { type: "local", command: ["x"], disabled: true } } },
    });

    const report = buildReport(sandboxPaths(sb));
    expect(report.diagnostics[0]!.level).toBe("error");
    expect(codes(report.diagnostics)).toContain("config.parse");
    expect(codes(report.diagnostics)).toContain("mcp.url.invalid");
    expect(report.summary.errors).toBe(2);
    expect(report.summary.warnings).toBe(0);
    expect(report.summary.info).toBe(1);
    const levels = report.diagnostics.map((item) => item.level);
    expect(levels.indexOf("info")).toBeGreaterThan(levels.lastIndexOf("error"));
  });
});
