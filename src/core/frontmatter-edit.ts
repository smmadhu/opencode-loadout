import { parseFrontmatter } from "./frontmatter.ts";

/**
 * In-place frontmatter edits for SKILL.md files that keep the rest of the file
 * (body, comments, unknown keys) untouched. Supports the fields OpenCode
 * reads: `name`, `description` and `metadata.opencode/autoinvoke`.
 */
export interface FrontmatterUpdates {
  /** undefined = leave as is; empty string = remove the key. */
  name?: string;
  description?: string;
  autoinvoke?: boolean;
}

function yamlString(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9 .,()/_-]*$/.test(value) && !value.endsWith(" ") && !value.includes("  ")) {
    return value;
  }
  return JSON.stringify(value);
}

function keyLineRegex(key: string): RegExp {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:${escaped}|"${escaped}"|'${escaped}')\\s*:`);
}

function findTopLevelKey(lines: string[], key: string): number {
  const re = keyLineRegex(key);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^[ \t]/.test(line)) continue;
    if (re.test(line)) return i;
  }
  return -1;
}

/** First line after `index` that is not indented (blank lines included). */
function blockEnd(lines: string[], index: number): number {
  let end = index + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    if (line.trim() !== "" && !/^[ \t]/.test(line)) break;
    end += 1;
  }
  return end;
}

function setScalarRendered(fmLines: string[], key: string, rendered: string | null): void {
  const index = findTopLevelKey(fmLines, key);
  if (rendered === null) {
    if (index !== -1) fmLines.splice(index, blockEnd(fmLines, index) - index);
    return;
  }
  if (index !== -1) {
    fmLines.splice(index, blockEnd(fmLines, index) - index, rendered);
  } else {
    fmLines.push(rendered);
  }
}

function setScalar(fmLines: string[], key: string, value: string | undefined): void {
  if (value === undefined) return;
  if (value === "") {
    setScalarRendered(fmLines, key, null);
    return;
  }
  setScalarRendered(fmLines, key, `${key}: ${yamlString(value)}`);
}

function setAutoinvoke(fmLines: string[], value: boolean): void {
  const bool = value ? "true" : "false";

  // 1. Existing one-level `opencode/autoinvoke` (usually under metadata).
  const oneLevel = /^([ \t]+)(?:"opencode\/autoinvoke"|'opencode\/autoinvoke'|opencode\/autoinvoke)\s*:.*$/;
  for (let i = 0; i < fmLines.length; i += 1) {
    const match = oneLevel.exec(fmLines[i]!);
    if (match) {
      fmLines[i] = `${match[1]}opencode/autoinvoke: ${bool}`;
      return;
    }
  }

  const metadataIndex = findTopLevelKey(fmLines, "metadata");
  if (metadataIndex !== -1) {
    // Normalize an inline scalar `metadata: ...` into a block before adding keys.
    const metadataLine = fmLines[metadataIndex]!;
    if (!/^metadata\s*:\s*(?:#.*)?$/.test(metadataLine)) {
      fmLines[metadataIndex] = "metadata:";
    }
    const metaEnd = blockEnd(fmLines, metadataIndex);

    // 2. Nested `metadata: { opencode: { autoinvoke: ... } }`.
    for (let i = metadataIndex + 1; i < metaEnd; i += 1) {
      const opencodeMatch = /^([ \t]+)(?:"opencode"|'opencode'|opencode)\s*:\s*$/.exec(fmLines[i]!);
      if (!opencodeMatch) continue;
      const opencodeIndent = opencodeMatch[1]!.length;
      let j = i + 1;
      while (j < metaEnd) {
        const line = fmLines[j]!;
        const indent = line.length - line.trimStart().length;
        if (line.trim() !== "" && indent <= opencodeIndent) break;
        const autoMatch = /^([ \t]+)(?:"autoinvoke"|'autoinvoke'|autoinvoke)\s*:/.exec(line);
        if (autoMatch) {
          fmLines[j] = `${autoMatch[1]}autoinvoke: ${bool}`;
          return;
        }
        j += 1;
      }
      fmLines.splice(i + 1, 0, `${" ".repeat(opencodeIndent + 2)}autoinvoke: ${bool}`);
      return;
    }

    // 3. Add the one-level key under an existing metadata map.
    let childIndent = "  ";
    for (let i = metadataIndex + 1; i < metaEnd; i += 1) {
      const line = fmLines[i]!;
      if (line.trim() === "") continue;
      const indent = line.length - line.trimStart().length;
      if (indent > 0) {
        childIndent = " ".repeat(indent);
        break;
      }
    }
    fmLines.splice(metadataIndex + 1, 0, `${childIndent}opencode/autoinvoke: ${bool}`);
    return;
  }

  fmLines.push("metadata:", `  opencode/autoinvoke: ${bool}`);
}

export function updateSkillFrontmatter(text: string, updates: FrontmatterUpdates): string {
  const bom = text.startsWith("\uFEFF");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  let hasFrontmatter = false;
  let fmEnd = -1;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        fmEnd = i;
        break;
      }
    }
    if (fmEnd === -1) {
      throw new Error("Cannot edit skill frontmatter: the opening --- has no closing ---.");
    }
    hasFrontmatter = true;
  }

  const name = updates.name !== undefined ? updates.name.trim() : undefined;
  const description =
    updates.description !== undefined ? updates.description.replace(/\s+/g, " ").trim() : undefined;

  let resultLines: string[];

  if (!hasFrontmatter) {
    const fm: string[] = [];
    if (name) fm.push(`name: ${yamlString(name)}`);
    if (description) fm.push(`description: ${yamlString(description)}`);
    if (updates.autoinvoke !== undefined) {
      fm.push("metadata:", `  opencode/autoinvoke: ${updates.autoinvoke ? "true" : "false"}`);
    }
    if (fm.length === 0) return text;
    resultLines = ["---", ...fm, "---", "", ...lines];
  } else {
    const fmLines = lines.slice(1, fmEnd);
    setScalar(fmLines, "name", name);
    setScalar(fmLines, "description", description);
    if (updates.autoinvoke !== undefined) setAutoinvoke(fmLines, updates.autoinvoke);
    resultLines = [...lines.slice(0, 1), ...fmLines, ...lines.slice(fmEnd)];
  }

  const joined = resultLines.join("\n").replace(/\n/g, eol);
  return (bom ? "\uFEFF" : "") + joined;
}

export interface FrontmatterFieldUpdate {
  key: string;
  /** null removes the key; strings are YAML-quoted when needed; numbers/booleans render raw. */
  value: string | number | boolean | null;
}

/** Update arbitrary top-level frontmatter scalar fields in place (markdown body untouched). */
export function updateFrontmatterFields(
  text: string,
  updates: readonly FrontmatterFieldUpdate[],
): string {
  if (updates.length === 0) return text;
  const bom = text.startsWith("\uFEFF");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  const render = (update: FrontmatterFieldUpdate): string | null => {
    if (update.value === null) return null;
    if (typeof update.value === "string") {
      if (update.value === "") return null;
      return `${update.key}: ${yamlString(update.value)}`;
    }
    return `${update.key}: ${String(update.value)}`;
  };

  let hasFrontmatter = false;
  let fmEnd = -1;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        fmEnd = i;
        break;
      }
    }
    if (fmEnd === -1) {
      throw new Error("Cannot edit frontmatter: the opening --- has no closing ---.");
    }
    hasFrontmatter = true;
  }

  let resultLines: string[];
  if (!hasFrontmatter) {
    const fm: string[] = [];
    for (const update of updates) {
      const rendered = render(update);
      if (rendered !== null) fm.push(rendered);
    }
    if (fm.length === 0) return text;
    resultLines = ["---", ...fm, "---", "", ...lines];
  } else {
    const fmLines = lines.slice(1, fmEnd);
    for (const update of updates) setScalarRendered(fmLines, update.key, render(update));
    resultLines = [...lines.slice(0, 1), ...fmLines, ...lines.slice(fmEnd)];
  }

  const joined = resultLines.join("\n").replace(/\n/g, eol);
  return (bom ? "\uFEFF" : "") + joined;
}

/** Sanity check that an edited text still parses as frontmatter. */
export function assertValidFrontmatter(text: string): void {
  const parsed = parseFrontmatter(text);
  if (parsed.error) throw new Error(`Frontmatter edit produced invalid frontmatter: ${parsed.error}`);
}
