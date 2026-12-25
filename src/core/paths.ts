import os from "node:os";
import path from "node:path";

export interface PathInput {
  /** Active working directory / project. Defaults to process.cwd(). */
  projectDir?: string;
  homeDir?: string;
  configDir?: string;
  systemConfigDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedPaths {
  projectDir: string;
  homeDir: string;
  /** OpenCode's user config directory (`~/.config/opencode` or `$XDG_CONFIG_HOME/opencode`). */
  configDir: string;
  /** Machine-wide config directory (`/etc/opencode`, `/Library/Application Support/opencode`, ...). */
  systemConfigDir: string;
  env: NodeJS.ProcessEnv;
}

export function resolvePaths(input: PathInput = {}): ResolvedPaths {
  const env = input.env ?? process.env;
  const homeDir = path.resolve(input.homeDir ?? os.homedir());
  const projectDir = path.resolve(input.projectDir ?? process.cwd());

  const configDir = path.resolve(
    input.configDir ??
      (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
        ? path.join(env.XDG_CONFIG_HOME, "opencode")
        : path.join(homeDir, ".config", "opencode")),
  );

  const systemConfigDir = path.resolve(
    input.systemConfigDir ?? env.LOADOUT_SYSTEM_CONFIG_DIR ?? defaultSystemConfigDir(env),
  );

  return { projectDir, homeDir, configDir, systemConfigDir, env };
}

function defaultSystemConfigDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "darwin") return "/Library/Application Support/opencode";
  if (process.platform === "win32") {
    return path.join(env.ProgramData ?? "C:\\ProgramData", "opencode");
  }
  return "/etc/opencode";
}

/** Absolute path from `dir` up to and including the filesystem root, or back down. */
export function ancestorDirs(dir: string, order: "root-first" | "leaf-first"): string[] {
  const dirs: string[] = [];
  let current = path.resolve(dir);
  // Guard against a broken parent chain (e.g. Windows drive roots).
  for (let i = 0; i < 1000; i += 1) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return order === "root-first" ? dirs.reverse() : dirs;
}

/** Collapse the home directory to `~` for display. */
export function displayPath(target: string, homeDir: string): string {
  const resolved = path.resolve(target);
  const home = path.resolve(homeDir);
  if (resolved === home) return "~";
  if (resolved.startsWith(home + path.sep)) return "~" + path.sep + resolved.slice(home.length + 1);
  return resolved;
}
