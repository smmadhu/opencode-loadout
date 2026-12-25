import fs from "node:fs";
import path from "node:path";

export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export function nextFreePath(base: string): string {
  let candidate = base;
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

export function resolveWriteTarget(file: string): string {
  try {
    // Follow an existing symlink so the link stays a link and its target gets the change.
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return file;
    }
  }
}

export function writeFileAtomic(file: string, content: string): void {
  const target = resolveWriteTarget(file);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  let mode = 0o644;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // new file
  }
  const tmp = path.join(dir, `.${path.basename(target)}.loadout-tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort
    }
    throw error;
  }
}
