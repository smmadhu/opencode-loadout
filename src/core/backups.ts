import fs from "node:fs";
import path from "node:path";

import { candidateLayers } from "./config.ts";
import { lineDiff } from "./diff.ts";
import { nextFreePath, stamp, writeFileAtomic } from "./fs-util.ts";
import { isPlainObject } from "./jsonc.ts";
import { ancestorDirs, resolvePaths, type PathInput, type ResolvedPaths } from "./paths.ts";
import { redactText, sanitizeConfigPreview } from "./redact.ts";
import type { Scope } from "./types.ts";

/**
 * Backup manifest + restore for loadout edits.
 *
 * Every successful write that replaced or removed something records an entry
 * under `<configDir>/loadout-backups/entries/<id>.json` pointing at the
 * backup copy that edit.ts created. Config backups still live next to the
 * config file (`<file>.loadout-bak.<timestamp>`); skill backups live under
 * `<configDir>/loadout-backups/skills/<timestamp>/`.
 *
 * Restoring also backs up the current target first, so an undo is itself
 * undoable.
 */

export class BackupError extends Error {}

export type BackupKind = "config" | "skill-file" | "skill-dir" | "agent-file" | "command-file";

export interface BackupEntry {
  id: string;
  createdAt: string;
  kind: BackupKind;
  /** Logical path that would be written on restore. */
  target: string;
  /** Backup copy of the pre-edit content. */
  backupPath: string;
  scope: Scope;
  /** Project directory active when the edit was made (used to scope undo). */
  projectDir?: string;
  /** Short label, e.g. `mcp:context7` or `skill:release`. */
  label: string;
  /** Human summary of the edit that produced this backup. */
  summary: string;
}

export interface BackupRecord {
  kind: BackupKind;
  target: string;
  backupPath: string;
  scope: Scope;
  projectDir?: string;
  label: string;
  summary: string;
}

export interface RestoreResult {
  summary: string;
  entry: BackupEntry;
  file: string;
  scope: Scope;
  diff: string[];
  dryRun: boolean;
  /** Backup of the state that was replaced by this restore, when one was made. */
  backupPath?: string;
}

function backupRoot(paths: ResolvedPaths): string {
  return path.join(paths.configDir, "loadout-backups");
}

function entriesDir(paths: ResolvedPaths): string {
  return path.join(backupRoot(paths), "entries");
}

function isBackupKind(value: unknown): value is BackupKind {
  return (
    value === "config" ||
    value === "skill-file" ||
    value === "skill-dir" ||
    value === "agent-file" ||
    value === "command-file"
  );
}

function isScope(value: unknown): value is Scope {
  return value === "system" || value === "global" || value === "project";
}

function parseEntry(value: unknown): BackupEntry | undefined {
  if (!isPlainObject(value)) return undefined;
  const { id, createdAt, kind, target, backupPath, scope, projectDir, label, summary } = value;
  if (
    typeof id !== "string" ||
    typeof createdAt !== "string" ||
    !isBackupKind(kind) ||
    typeof target !== "string" ||
    typeof backupPath !== "string" ||
    !isScope(scope) ||
    typeof label !== "string" ||
    typeof summary !== "string"
  ) {
    return undefined;
  }
  return {
    id,
    createdAt,
    kind,
    target,
    backupPath,
    scope,
    ...(typeof projectDir === "string" ? { projectDir } : {}),
    label,
    summary,
  };
}

/** Record backups created by an edit. Returns the entries that were written. */
export function recordBackups(paths: ResolvedPaths, records: readonly BackupRecord[]): BackupEntry[] {
  const dir = entriesDir(paths);
  const written: BackupEntry[] = [];
  for (const record of records) {
    if (!record.backupPath) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      let id = stamp();
      let file = path.join(dir, `${id}.json`);
      let counter = 1;
      while (fs.existsSync(file)) {
        id = `${stamp()}-${counter}`;
        file = path.join(dir, `${id}.json`);
        counter += 1;
      }
      const entry: BackupEntry = {
        id,
        createdAt: new Date().toISOString(),
        ...record,
        projectDir: record.projectDir ?? paths.projectDir,
      };
      writeFileAtomic(file, `${JSON.stringify(entry, null, 2)}\n`);
      written.push(entry);
    } catch {
      // Manifest recording is best-effort; the backup file itself still exists.
    }
  }
  return written;
}

function readManifest(paths: ResolvedPaths): BackupEntry[] {
  const dir = entriesDir(paths);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries: BackupEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      const entry = parseEntry(parsed);
      if (entry) entries.push(entry);
    } catch {
      // ignore malformed sidecars
    }
  }
  return entries;
}

function isInside(file: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function inferScope(paths: ResolvedPaths, target: string): Scope {
  if (isInside(target, paths.projectDir)) return "project";
  if (isInside(target, paths.configDir)) return "global";
  return "system";
}

function candidateBackupDirs(paths: ResolvedPaths): string[] {
  const dirs = new Set<string>();
  dirs.add(paths.systemConfigDir);
  dirs.add(paths.configDir);
  for (const layer of candidateLayers(paths)) dirs.add(path.dirname(layer.path));
  for (const dir of ancestorDirs(paths.projectDir, "root-first")) {
    dirs.add(dir);
    dirs.add(path.join(dir, ".opencode"));
  }
  return [...dirs];
}

/** Older config backups created before the manifest existed: `<file>.loadout-bak.<stamp>`. */
function discoverLegacyConfigBackups(paths: ResolvedPaths, existing: readonly BackupEntry[]): BackupEntry[] {
  const marker = ".loadout-bak.";
  const knownBackups = new Set(existing.map((entry) => path.resolve(entry.backupPath)));
  const knownIds = new Set(existing.map((entry) => entry.id));
  const out: BackupEntry[] = [];

  for (const dir of candidateBackupDirs(paths)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const index = name.lastIndexOf(marker);
      if (index <= 0) continue;
      const backupPath = path.join(dir, name);
      if (knownBackups.has(path.resolve(backupPath))) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(backupPath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }
      const targetName = name.slice(0, index);
      const stampPart = name.slice(index + marker.length);
      const target = path.join(dir, targetName);
      let id = `legacy-${targetName}-${stampPart}`;
      let counter = 1;
      while (knownIds.has(id)) {
        id = `legacy-${targetName}-${stampPart}-${counter}`;
        counter += 1;
      }
      knownIds.add(id);
      out.push({
        id,
        createdAt: stat.mtime.toISOString(),
        kind: "config",
        target,
        backupPath,
        scope: inferScope(paths, target),
        label: "config backup (legacy)",
        summary: `Backup of ${target}`,
      });
    }
  }
  return out;
}

function sortEntries(entries: BackupEntry[]): BackupEntry[] {
  return entries.sort((a, b) => {
    const time = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (time !== 0 && !Number.isNaN(time)) return time;
    return b.id.localeCompare(a.id);
  });
}

function relevantToProject(paths: ResolvedPaths, entry: BackupEntry): boolean {
  // Global/system backups affect every project; project backups only the project they belong to.
  if (entry.scope !== "project") return true;
  if (isInside(entry.target, paths.projectDir)) return true;
  return entry.projectDir !== undefined && path.resolve(entry.projectDir) === path.resolve(paths.projectDir);
}

/** List backups newest first, including legacy config backups. */
export function listBackups(
  options: PathInput & { includeLegacy?: boolean; allProjects?: boolean } = {},
): BackupEntry[] {
  const paths = resolvePaths(options);
  const entries = readManifest(paths);
  if (options.includeLegacy !== false) {
    entries.push(...discoverLegacyConfigBackups(paths, entries));
  }
  const filtered = options.allProjects ? entries : entries.filter((entry) => relevantToProject(paths, entry));
  return sortEntries(filtered);
}

function listFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile()) {
        try {
          files.set(rel, fs.readFileSync(full, "utf8"));
        } catch {
          files.set(rel, "");
        }
      }
    }
  };
  walk(root, "");
  return files;
}

function directoryDiff(beforeRoot: string, afterRoot: string): string[] {
  const before = fs.existsSync(beforeRoot) ? listFiles(beforeRoot) : new Map<string, string>();
  const after = listFiles(afterRoot);
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const diff: string[] = [];
  for (const name of names) {
    const had = before.has(name);
    const has = after.has(name);
    if (!had && has) diff.push(`+ ${name}`);
    else if (had && !has) diff.push(`- ${name}`);
    else if (before.get(name) !== after.get(name)) {
      diff.push(`- ${name}`);
      diff.push(`+ ${name}`);
    }
  }
  return diff;
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function computeDiff(entry: BackupEntry): string[] {
  if (entry.kind === "config") {
    return lineDiff(sanitizeConfigPreview(readText(entry.target)), sanitizeConfigPreview(readText(entry.backupPath)));
  }
  if (entry.kind === "skill-file" || entry.kind === "agent-file" || entry.kind === "command-file") {
    return lineDiff(readText(entry.target), readText(entry.backupPath)).map((line) => redactText(line));
  }
  return directoryDiff(entry.target, entry.backupPath);
}

function restoreDirectory(backupPath: string, target: string): void {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = `${target}.loadout-restore-${process.pid}-${Date.now()}`;
  try {
    fs.cpSync(backupPath, tmp, { recursive: true });
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: false });
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort
    }
    throw error;
  }
}

/** Snapshot the current target before a restore so the undo can itself be undone. */
function backupBeforeRestore(paths: ResolvedPaths, entry: BackupEntry): string | undefined {
  if (!fs.existsSync(entry.target)) return undefined;
  try {
    if (entry.kind === "config") {
      const backupPath = nextFreePath(`${entry.target}.loadout-bak.${stamp()}`);
      fs.copyFileSync(entry.target, backupPath);
      recordBackups(paths, [
        {
          kind: "config",
          target: entry.target,
          backupPath,
          scope: entry.scope,
          label: `pre-restore: ${entry.label}`,
          summary: `Backup before restoring ${entry.id}`,
        },
      ]);
      return backupPath;
    }

    const root = path.join(backupRoot(paths), "restore", stamp());
    fs.mkdirSync(root, { recursive: true });
    const backupPath = nextFreePath(path.join(root, path.basename(entry.target)));
    if (entry.kind === "skill-dir") {
      fs.cpSync(entry.target, backupPath, { recursive: true });
    } else {
      fs.copyFileSync(entry.target, backupPath);
    }
    recordBackups(paths, [
      {
        kind: entry.kind,
        target: entry.target,
        backupPath,
        scope: entry.scope,
        label: `pre-restore: ${entry.label}`,
        summary: `Backup before restoring ${entry.id}`,
      },
    ]);
    return backupPath;
  } catch {
    return undefined;
  }
}

/** Restore a backup by id, or the newest backup when `id` is omitted. */
export function restoreBackup(
  options: PathInput & { id?: string; dryRun?: boolean },
): RestoreResult {
  const paths = resolvePaths(options);
  const entry = options.id
    ? listBackups({ ...options, allProjects: true }).find(
        (item) => item.id === options.id || item.backupPath === options.id,
      )
    : listBackups(options)[0];
  if (!entry) {
    throw new BackupError(
      options.id ? `Backup "${options.id}" was not found.` : "No backups found to restore.",
    );
  }
  if (!fs.existsSync(entry.backupPath)) {
    throw new BackupError(`Backup data for "${entry.id}" no longer exists: ${entry.backupPath}`);
  }

  const diff = computeDiff(entry);
  const base = { entry, file: entry.target, scope: entry.scope, diff };
  if (diff.length === 0) {
    return {
      ...base,
      summary: `No changes: ${entry.target} already matches backup ${entry.id}`,
      dryRun: Boolean(options.dryRun),
    };
  }
  if (options.dryRun) {
    return {
      ...base,
      summary: `Would restore backup ${entry.id} (${entry.kind}) to ${entry.target}`,
      dryRun: true,
    };
  }

  const backupPath = backupBeforeRestore(paths, entry);
  if (entry.kind === "skill-dir") {
    restoreDirectory(entry.backupPath, entry.target);
  } else {
    writeFileAtomic(entry.target, readText(entry.backupPath));
  }

  return {
    ...base,
    summary: `Restored backup ${entry.id} to ${entry.target}`,
    dryRun: false,
    ...(backupPath ? { backupPath } : {}),
  };
}
