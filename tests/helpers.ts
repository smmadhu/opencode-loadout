import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Sandbox {
  root: string;
  homeDir: string;
  projectDir: string;
  configDir: string;
  systemConfigDir: string;
  env: NodeJS.ProcessEnv;
  /** Absolute path inside the sandbox root. */
  p(...parts: string[]): string;
  /** Write a file at a path relative to the sandbox root. */
  write(rel: string, content: unknown): string;
  cleanup(): void;
}

export function createSandbox(): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loadout-test-"));
  const homeDir = path.join(root, "home");
  const projectDir = path.join(homeDir, "work", "demo");
  const configDir = path.join(homeDir, ".config", "opencode");
  const systemConfigDir = path.join(root, "system");

  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(systemConfigDir, { recursive: true });

  return {
    root,
    homeDir,
    projectDir,
    configDir,
    systemConfigDir,
    env: {},
    p: (...parts) => path.join(root, ...parts),
    write(rel, content) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content, null, 2));
      return full;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Options for buildReport/buildSkillInventory pointing at a sandbox. */
export function sandboxPaths(sb: Sandbox) {
  return {
    projectDir: sb.projectDir,
    homeDir: sb.homeDir,
    configDir: sb.configDir,
    systemConfigDir: sb.systemConfigDir,
    env: sb.env,
  };
}

export function skillDoc(frontmatter: string, body = "# Body\n"): string {
  return `---\n${frontmatter}\n---\n\n${body}`;
}
