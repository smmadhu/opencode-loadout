import fs from "node:fs";
import path from "node:path";

import { ancestorDirs, type ResolvedPaths } from "./paths.ts";
import { isPlainObject, parseJsonc } from "./jsonc.ts";
import type { ConfigLayer, LayerKind, LoadedLayer } from "./types.ts";

/**
 * Config file discovery for OpenCode V2.
 *
 * Precedence, lowest to highest:
 *   1. system config directory (`/etc/opencode`, `/Library/Application Support/opencode`, ...)
 *   2. global `~/.config/opencode/opencode.json(c)`
 *   3. project `opencode.json(c)` from the filesystem root down to the project
 *   4. project `.opencode/opencode.json(c)` from the filesystem root down to the project
 *
 * As documented: every `.opencode` config overrides every direct config, and
 * both override the global config. If both `opencode.json` and
 * `opencode.jsonc` exist in the same directory, the `.jsonc` file is treated
 * as higher precedence.
 */
const FILENAMES = ["opencode.json", "opencode.jsonc"] as const;

export interface DiscoverOptions {
  /** Only consider system + global configuration. */
  globalOnly?: boolean;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function candidateLayers(paths: ResolvedPaths, options: DiscoverOptions = {}): ConfigLayer[] {
  const layers: ConfigLayer[] = [];

  const pushDir = (dir: string, scope: ConfigLayer["scope"], kind: LayerKind, names: readonly string[] = FILENAMES) => {
    for (const name of names) {
      const file = path.join(dir, name);
      if (isFile(file)) layers.push({ path: file, scope, kind });
    }
  };

  pushDir(paths.systemConfigDir, "system", "system");
  pushDir(paths.configDir, "global", "global");

  if (!options.globalOnly) {
    const dirs = ancestorDirs(paths.projectDir, "root-first");

    for (const dir of dirs) {
      pushDir(dir, "project", "project-direct");
    }
    for (const dir of dirs) {
      pushDir(path.join(dir, ".opencode"), "project", "project-dotopencode");
    }
  }

  return layers;
}

export function discoverLayers(paths: ResolvedPaths, options: DiscoverOptions = {}): LoadedLayer[] {
  return candidateLayers(paths, options).map((layer, order) => {
    const loaded: LoadedLayer = { ...layer, order };
    let text: string;
    try {
      text = fs.readFileSync(layer.path, "utf8");
    } catch (error) {
      loaded.parseError = error instanceof Error ? error.message : String(error);
      return loaded;
    }

    const parsed = parseJsonc(text);
    if (!parsed.ok) {
      loaded.parseError = parsed.error;
      return loaded;
    }
    if (!isPlainObject(parsed.value)) {
      loaded.parseError = "config root must be a JSON object";
      return loaded;
    }
    loaded.data = parsed.value;
    return loaded;
  });
}

/**
 * Flat list of `{env:NAME}` references found in a string value.
 * OpenCode substitutes these at load time; unset variables become "".
 */
const ENV_REF = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function envRefs(value: string): string[] {
  const refs: string[] = [];
  for (const match of value.matchAll(ENV_REF)) {
    const name = match[1]!;
    if (!refs.includes(name)) refs.push(name);
  }
  return refs;
}

/** True when the whole value is one or more `{env:...}` references and nothing else. */
export function isOnlyEnvRefs(value: string): boolean {
  const matches = [...value.matchAll(ENV_REF)];
  return matches.length > 0 && matches.map((match) => match[0]).join("") === value;
}
