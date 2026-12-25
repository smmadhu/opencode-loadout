/**
 * Minimal, dependency-free JSONC parsing.
 *
 * Strips `//` and `/* *\/` comments and trailing commas while respecting
 * string literals, then delegates the actual parse to `JSON.parse`. Good
 * enough for reading OpenCode's `opencode.json(c)` files; comment-preserving
 * *edits* will need a proper JSONC editor in a later step.
 */

export type JsoncResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

function stripComments(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];

    if (inString) {
      out += c;
      if (c === "\\") {
        if (n !== undefined) {
          out += n;
          i += 2;
          continue;
        }
      } else if (c === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (c === '"') {
      inString = true;
      out += c;
      i += 1;
      continue;
    }

    if (c === "/" && n === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }

    if (c === "/" && n === "*") {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        // Preserve line breaks so reported positions stay roughly accurate.
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      if (!closed) return out + "\0UNTERMINATED_COMMENT";
      continue;
    }

    out += c;
    i += 1;
  }

  return out;
}

function stripTrailingCommas(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;

  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];

    if (inString) {
      out += c;
      if (c === "\\") {
        if (n !== undefined) {
          out += n;
          i += 2;
          continue;
        }
      } else if (c === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (c === '"') {
      inString = true;
      out += c;
      i += 1;
      continue;
    }

    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      const next = text[j];
      if (next === "}" || next === "]") {
        i += 1;
        continue;
      }
    }

    out += c;
    i += 1;
  }

  return out;
}

export function parseJsonc(input: string): JsoncResult {
  const text = input.replace(/^\uFEFF/, "");
  const stripped = stripComments(text);

  if (stripped.endsWith("\0UNTERMINATED_COMMENT")) {
    return { ok: false, error: "unterminated block comment" };
  }

  if (stripped.trim() === "") {
    return { ok: false, error: "empty config file" };
  }

  try {
    return { ok: true, value: JSON.parse(stripTrailingCommas(stripped)) };
  } catch (error) {
    return { ok: false, error: describeJsonError(stripped, error) };
  }
}

function describeJsonError(text: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const match = /position (\d+)/.exec(message);
  if (!match) return message;
  const position = Number(match[1]);
  const before = text.slice(0, position);
  const line = before.split("\n").length;
  const column = position - before.lastIndexOf("\n");
  return `${message} (line ${line}, column ${column})`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
