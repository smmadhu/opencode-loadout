/**
 * Small frontmatter reader for SKILL.md files.
 *
 * Deliberately dependency-free: supports the YAML subset skills actually use
 * for the fields OpenCode reads (`name`, `description`,
 * `disable-model-invocation`, `metadata.opencode/autoinvoke`), including
 * quoted scalars, nested maps and `|` / `>` block scalars. Lists and anchors
 * are ignored. Unknown fields are parsed best-effort and not interpreted.
 */

export interface FrontmatterResult {
  hasFrontmatter: boolean;
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

export function parseFrontmatter(content: string): FrontmatterResult {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");

  if (lines.length === 0 || lines[0]!.trim() !== "---") {
    return { hasFrontmatter: false, data: {}, body: text };
  }

  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trimEnd();
    if (trimmed === "---" || trimmed === "...") {
      end = i;
      break;
    }
  }

  if (end === -1) {
    return {
      hasFrontmatter: true,
      data: {},
      body: text,
      error: "unterminated frontmatter (missing closing ---)",
    };
  }

  const yaml = lines.slice(1, end);
  const body = lines.slice(end + 1).join("\n");
  return { hasFrontmatter: true, data: parseYamlMap(yaml), body };
}

interface Frame {
  indent: number;
  obj: Record<string, unknown>;
}

function parseYamlMap(lines: string[]): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: Frame[] = [{ indent: -1, obj: root }];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i]!;
    // Tolerate tab indentation by expanding it.
    const expanded = rawLine.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
    const trimmed = expanded.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }

    const indent = expanded.length - expanded.trimStart().length;
    const content = expanded.slice(indent);

    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const frame = stack[stack.length - 1]!;

    // Sequences are not needed for the fields we read; skip item lines.
    if (content.startsWith("- ") || content === "-") {
      i += 1;
      continue;
    }

    const split = splitKeyValue(content);
    if (!split) {
      i += 1;
      continue;
    }
    const { key, rest } = split;

    if (rest === "") {
      const child: Record<string, unknown> = {};
      frame.obj[key] = child;
      stack.push({ indent, obj: child });
      i += 1;
      continue;
    }

    if (/^[|>][+-]?\d*$/.test(rest)) {
      const folded = rest.startsWith(">");
      const collected: string[] = [];
      let j = i + 1;
      let blockIndent: number | undefined;
      while (j < lines.length) {
        const line = lines[j]!;
        if (line.trim() === "") {
          collected.push("");
          j += 1;
          continue;
        }
        const lineIndent = line.length - line.trimStart().length;
        if (lineIndent <= indent) break;
        if (blockIndent === undefined) blockIndent = lineIndent;
        collected.push(line.slice(Math.min(lineIndent, blockIndent)));
        j += 1;
      }
      while (collected.length > 0 && collected[collected.length - 1] === "") collected.pop();
      frame.obj[key] = folded ? foldLines(collected) : collected.join("\n");
      i = j;
      continue;
    }

    frame.obj[key] = parseScalar(rest);
    i += 1;
  }

  return root;
}

function foldLines(lines: string[]): string {
  let out = "";
  for (const line of lines) {
    if (line === "") {
      out += "\n";
      continue;
    }
    if (out !== "" && !out.endsWith("\n")) out += " ";
    out += line;
  }
  return out;
}

function splitKeyValue(content: string): { key: string; rest: string } | null {
  const first = content[0];
  let key: string;
  let restStart: number;

  if (first === '"' || first === "'") {
    const close = findQuoteEnd(content, first);
    if (close === -1) return null;
    key = unquoteScalar(content.slice(0, close + 1));
    let i = close + 1;
    while (i < content.length && content[i] === " ") i += 1;
    if (content[i] !== ":") return null;
    restStart = i + 1;
  } else {
    const colon = content.indexOf(":");
    if (colon === -1) return null;
    key = content.slice(0, colon).trim();
    restStart = colon + 1;
  }

  if (key === "") return null;
  const rest = stripInlineComment(content.slice(restStart).trim());
  return { key, rest };
}

function findQuoteEnd(s: string, quote: string): number {
  for (let i = 1; i < s.length; i += 1) {
    const c = s[i]!;
    if (quote === '"' && c === "\\") {
      i += 1;
      continue;
    }
    if (c === quote) {
      if (quote === "'" && s[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function stripInlineComment(s: string): string {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]!;
    if (quote) {
      if (quote === '"' && c === "\\") {
        i += 1;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "#" && i > 0 && /\s/.test(s[i - 1]!)) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "") return "";
  if (s === "{}") return {};
  if (s === "[]") return [];

  if (s.startsWith('"') || s.startsWith("'")) {
    const quote = s[0]!;
    const end = findQuoteEnd(s, quote);
    if (end === s.length - 1) return unquoteScalar(s);
  }

  if (s === "true" || s === "True" || s === "TRUE") return true;
  if (s === "false" || s === "False" || s === "FALSE") return false;
  if (s === "null" || s === "Null" || s === "NULL" || s === "~") return null;
  if (/^[+-]?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^[+-]?(\d+\.\d*|\.\d+)$/.test(s)) return Number.parseFloat(s);
  return s;
}

function unquoteScalar(s: string): string {
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s
        .slice(1, -1)
        .replace(/\\(["\\nrt])/g, (_, c: string) => ({ '"': '"', "\\": "\\", n: "\n", r: "\r", t: "\t" })[c] ?? c);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

export function coerceBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true" || text === "yes") return true;
    if (text === "false" || text === "no") return false;
  }
  return undefined;
}
