import { afterEach, describe, expect, test } from "bun:test";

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

function writeSkill(sb: Sandbox, relDir: string, frontmatter: string, body = "# Body\n"): void {
  sb.write(`${relDir}/SKILL.md`, skillDoc(frontmatter, body));
}

describe("skill discovery", () => {
  test("finds flat and nested skills, skips hidden/node_modules/too-deep, stops at SKILL.md dirs", () => {
    const sb = sandbox();
    const root = "home/.config/opencode/skills";

    sb.write(`${root}/flat-skill.md`, skillDoc("name: Flat Skill\ndescription: A flat skill"));
    writeSkill(sb, `${root}/group/deep-skill`, "name: Deep Skill\ndescription: Nested two levels down");
    writeSkill(sb, `${root}/.hidden/hidden-skill`, "description: Hidden grouping dir");
    writeSkill(sb, `${root}/node_modules/pkg`, "description: In node_modules");
    writeSkill(sb, `${root}/group/.secret/hidden-nested`, "description: Hidden nested dir");
    sb.write(`${root}/SKILL.md`, skillDoc("description: Root-level SKILL.md is not a flat skill"));
    sb.write(`${root}/notes.txt`, "not a skill");

    // A directory with SKILL.md is one skill and is not searched further.
    writeSkill(sb, `${root}/outer`, "description: Outer skill");
    writeSkill(sb, `${root}/outer/inner`, "description: Inner skill inside outer");

    // Depth limit: six directories below the source root are searched.
    writeSkill(sb, `${root}/d1/d2/d3/d4/d5/d6`, "description: Exactly at depth six");
    writeSkill(sb, `${root}/x1/x2/x3/x4/x5/x6/x7`, "description: Depth seven is too deep");

    const report = buildReport(sandboxPaths(sb));
    expect(report.skills.map((skill) => skill.id)).toEqual(["d6", "deep-skill", "flat-skill", "outer"]);

    const flat = report.skills.find((skill) => skill.id === "flat-skill")!;
    expect(flat.name).toBe("Flat Skill");
    expect(flat.description).toBe("A flat skill");
    expect(flat.format).toBe("flat");
    expect(flat.origin).toBe("opencode");
    expect(flat.scope).toBe("global");
    expect(flat.autoinvoke).toBe(true);
    expect(flat.hiddenFromModel).toBe(false);
    expect(flat.path.endsWith("flat-skill.md")).toBe(true);
    expect(flat.sourceRoot).toBe(sb.p(root));

    const deep = report.skills.find((skill) => skill.id === "deep-skill")!;
    expect(deep.format).toBe("dir");
    expect(deep.name).toBe("Deep Skill");
    expect(deep.path.endsWith("group/deep-skill/SKILL.md")).toBe(true);
  });

  test("applies source precedence and records shadowed definitions", () => {
    const sb = sandbox();
    writeSkill(sb, "home/.claude/skills/shared", "description: claude global");
    writeSkill(sb, "home/work/.claude/skills/shared", "description: claude project ancestor");
    writeSkill(sb, "home/.agents/skills/shared", "description: agents global");
    writeSkill(sb, "home/work/.agents/skills/shared", "description: agents project ancestor");
    writeSkill(sb, "home/.config/opencode/skills/shared", "description: native global");
    writeSkill(sb, "home/work/demo/.opencode/skills/shared", "description: project native");
    writeSkill(sb, "home/work/demo/extra-skills/shared", "description: explicit config");
    sb.write("home/work/demo/opencode.json", { skills: ["./extra-skills"] });

    const report = buildReport(sandboxPaths(sb));
    const shared = report.skills.find((skill) => skill.id === "shared")!;
    expect(shared.description).toBe("explicit config");
    expect(shared.origin).toBe("config");
    expect(shared.scope).toBe("project");
    expect(shared.shadowed.map((shadow) => shadow.path)).toEqual([
      sb.p("home/.claude/skills/shared/SKILL.md"),
      sb.p("home/work/.claude/skills/shared/SKILL.md"),
      sb.p("home/.agents/skills/shared/SKILL.md"),
      sb.p("home/work/.agents/skills/shared/SKILL.md"),
      sb.p("home/.config/opencode/skills/shared/SKILL.md"),
      sb.p("home/work/demo/.opencode/skills/shared/SKILL.md"),
    ]);

    const shadowDiag = report.diagnostics.find((item) => item.code === "skill.shadowed");
    expect(shadowDiag).toBeDefined();
    expect(shadowDiag!.level).toBe("info");
    expect(shadowDiag!.message).toContain("defined in 7 places");

    // Without the explicit entry, the project's .opencode/skills copy wins over global sources.
    sb.write("home/work/demo/opencode.json", {});
    const withoutExplicit = buildReport(sandboxPaths(sb));
    const winner = withoutExplicit.skills.find((skill) => skill.id === "shared")!;
    expect(winner.description).toBe("project native");
    expect(winner.origin).toBe("opencode");
    expect(winner.shadowed).toHaveLength(5);
  });

  test("handles config skills entries: relative to project, ~/, absolute, catalogs, missing", () => {
    const sb = sandbox();
    const absoluteRoot = sb.p("abs-skills");
    sb.write("abs-skills/abs-skill/SKILL.md", skillDoc("description: Absolute root skill"));
    writeSkill(sb, "home/shared-skills/tilde-skill", "description: Tilde root skill");
    writeSkill(sb, "home/work/demo/team-skills/rel-skill", "description: Relative root skill");
    sb.write("home/work/demo/team-skills/flat-config.md", skillDoc("description: Flat skill from a config source"));
    writeSkill(sb, "home/work/demo/global-skills/global-cfg", "description: Global config entry resolves from the working directory");

    sb.write("home/work/demo/.opencode/opencode.json", {
      skills: [
        "./team-skills",
        "~/shared-skills",
        absoluteRoot,
        "https://example.com/opencode/skills/",
        "./missing-skills",
      ],
    });
    sb.write("home/.config/opencode/opencode.json", { skills: ["./global-skills"] });

    const report = buildReport(sandboxPaths(sb));
    const byId = new Map(report.skills.map((skill) => [skill.id, skill]));

    expect(byId.get("rel-skill")).toMatchObject({ origin: "config", scope: "project", sourceRoot: sb.p("home/work/demo/team-skills") });
    expect(byId.get("flat-config")).toMatchObject({ format: "flat", origin: "config", scope: "project" });
    expect(byId.get("tilde-skill")).toMatchObject({ origin: "config", scope: "project", sourceRoot: sb.p("home/shared-skills") });
    expect(byId.get("abs-skill")).toMatchObject({ origin: "config", scope: "project", sourceRoot: absoluteRoot });
    expect(byId.get("global-cfg")).toMatchObject({ origin: "config", scope: "global" });

    const catalog = report.diagnostics.find((item) => item.code === "skill.catalog.skipped");
    expect(catalog).toBeDefined();
    expect(catalog!.level).toBe("info");
    expect(catalog!.message).toContain("https://example.com/opencode/skills/");

    const missing = report.diagnostics.find((item) => item.code === "skill.source.missing");
    expect(missing).toBeDefined();
    expect(missing!.level).toBe("warn");
    expect(missing!.message).toContain("./missing-skills");
    expect(missing!.path).toBe(sb.p("home/work/demo/.opencode/opencode.json"));

    // Invalid `skills` shapes are reported, not fatal.
    sb.write("home/work/demo/.opencode/opencode.json", { skills: "not-an-array" });
    const invalid = buildReport(sandboxPaths(sb)).diagnostics.find((item) => item.code === "skill.config.invalid");
    expect(invalid).toBeDefined();
    expect(invalid!.level).toBe("warn");
  });

  test("reads autoinvoke and description fields from frontmatter", () => {
    const sb = sandbox();
    const root = "home/.config/opencode/skills";

    writeSkill(sb, `${root}/hidden`, "name: Hidden\ndescription: Hidden via metadata\nmetadata:\n  opencode/autoinvoke: false");
    writeSkill(sb, `${root}/legacy-hidden`, "description: Hidden via legacy field\ndisable-model-invocation: true");
    writeSkill(
      sb,
      `${root}/both`,
      "description: Metadata wins over the legacy field\ndisable-model-invocation: true\nmetadata:\n  opencode/autoinvoke: true",
    );
    writeSkill(sb, `${root}/no-desc`, "name: No Description");
    writeSkill(sb, `${root}/Bad_ID`, "description: Non-portable identifier");
    sb.write(`${root}/broken/SKILL.md`, "---\nname: Broken\nno closing delimiter\n");

    const report = buildReport(sandboxPaths(sb));
    const byId = new Map(report.skills.map((skill) => [skill.id, skill]));

    expect(byId.get("hidden")).toMatchObject({ autoinvoke: false, hiddenFromModel: true });
    expect(byId.get("legacy-hidden")).toMatchObject({ autoinvoke: false, hiddenFromModel: true, disableModelInvocation: true });
    expect(byId.get("both")).toMatchObject({ autoinvoke: true, hiddenFromModel: false });

    const noDesc = byId.get("no-desc")!;
    expect(noDesc.name).toBe("No Description");
    expect(noDesc.description).toBeUndefined();

    expect(byId.get("Bad_ID")!.name).toBe("Bad_ID"); // name defaults to the ID
    expect(byId.get("broken")!.frontmatterError).toContain("unterminated frontmatter");

    const codes = (entity: string) =>
      report.diagnostics.filter((item) => item.entity === entity).map((item) => item.code);
    expect(codes("hidden")).toContain("skill.autoinvoke.off");
    expect(codes("legacy-hidden")).toContain("skill.autoinvoke.off");
    expect(codes("both")).not.toContain("skill.autoinvoke.off");
    expect(codes("no-desc")).toContain("skill.description.missing");
    expect(codes("Bad_ID")).toContain("skill.id.nonportable");
    expect(codes("broken")).toEqual(expect.arrayContaining(["skill.frontmatter.invalid", "skill.description.missing"]));

    const missingDesc = report.diagnostics.find((item) => item.code === "skill.description.missing")!;
    expect(missingDesc.level).toBe("warn");
  });

  test("evaluates skill permissions: last matching rule wins, deny hides, ask flags", () => {
    const sb = sandbox();
    sb.write("home/.config/opencode/opencode.json", {
      permissions: [
        { action: "skill", resource: "*", effect: "allow" },
        { action: "skill", resource: "internal-*", effect: "deny" },
        { action: "skill", resource: "internal-ok", effect: "allow" },
        { action: "skill", resource: "ask-*", effect: "ask" },
        { action: "execute", resource: "*", effect: "deny" },
      ],
    });
    sb.write("home/work/demo/opencode.json", {
      permissions: [{ action: "skill", resource: "internal-ok", effect: "deny" }],
    });

    const root = "home/work/demo/.opencode/skills";
    writeSkill(sb, `${root}/internal-bad`, "description: Denied by wildcard rule");
    writeSkill(sb, `${root}/internal-ok`, "description: Denied only by the project rule");
    writeSkill(sb, `${root}/ask-me`, "description: Asks before loading");
    writeSkill(sb, `${root}/public-one`, "description: Allowed by the catch-all rule");
    const hiddenViaSetting = `${root}/hidden-via-setting`;
    writeSkill(sb, hiddenViaSetting, "description: Hidden by metadata\nmetadata:\n  opencode/autoinvoke: false");

    const report = buildReport(sandboxPaths(sb));
    const byId = new Map(report.skills.map((skill) => [skill.id, skill]));

    expect(byId.get("internal-bad")!.permission).toEqual({
      effect: "deny",
      rule: { resource: "internal-*", effect: "deny" },
    });
    expect(byId.get("internal-bad")!.hiddenFromModel).toBe(true);
    expect(byId.get("internal-ok")!.permission).toEqual({
      effect: "deny",
      rule: { resource: "internal-ok", effect: "deny" },
    });
    expect(byId.get("internal-ok")!.hiddenFromModel).toBe(true);
    expect(byId.get("ask-me")!.permission.effect).toBe("ask");
    expect(byId.get("ask-me")!.hiddenFromModel).toBe(false);
    expect(byId.get("public-one")!.permission).toEqual({
      effect: "allow",
      rule: { resource: "*", effect: "allow" },
    });
    expect(byId.get("public-one")!.hiddenFromModel).toBe(false);

    const diagCodes = (entity: string) =>
      report.diagnostics.filter((item) => item.entity === entity).map((item) => item.code);
    expect(diagCodes("internal-bad")).toContain("skill.permission.denied");
    expect(diagCodes("internal-ok")).toContain("skill.permission.denied");
    expect(diagCodes("ask-me")).toContain("skill.permission.ask");
    expect(diagCodes("public-one")).toEqual([]);
    expect(report.diagnostics.find((item) => item.code === "skill.permission.denied")!.level).toBe("warn");
    expect(report.diagnostics.find((item) => item.code === "skill.permission.ask")!.level).toBe("info");

    // Remove the project override: the global `internal-ok` allow rule now wins.
    sb.write("home/work/demo/opencode.json", {});
    const withoutOverride = buildReport(sandboxPaths(sb));
    const internalOk = withoutOverride.skills.find((skill) => skill.id === "internal-ok")!;
    expect(internalOk.permission).toEqual({
      effect: "allow",
      rule: { resource: "internal-ok", effect: "allow" },
    });
    expect(internalOk.hiddenFromModel).toBe(false);
  });

  test("globalOnly ignores project and ancestor sources", () => {
    const sb = sandbox();
    writeSkill(sb, "home/.config/opencode/skills/global-skill", "description: Global native");
    writeSkill(sb, "home/.claude/skills/compat-skill", "description: Global compat");
    writeSkill(sb, "home/work/.claude/skills/ancestor-skill", "description: Ancestor compat");
    writeSkill(sb, "home/work/demo/.opencode/skills/project-skill", "description: Project native");

    const report = buildReport({ ...sandboxPaths(sb), globalOnly: true });
    expect(report.skills.map((skill) => skill.id)).toEqual(["compat-skill", "global-skill"]);
    expect(report.skills.every((skill) => skill.scope === "global" || skill.scope === "system")).toBe(true);
  });
});
