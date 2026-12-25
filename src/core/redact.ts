import { envRefs, isOnlyEnvRefs } from "./config.ts";

/**
 * Redaction helpers for anything shown to the user or serialized to JSON:
 * URLs with credentials/query secrets, command-line flags carrying secrets,
 * and config diff previews that would otherwise include untouched context
 * lines containing literal secrets.
 */
export const SENSITIVE_KEY =
  /(token|key|secret|password|passwd|auth|cookie|credential|bearer|private|signature)/i;

const SENSITIVE_FLAG =
  /^--?[A-Za-z0-9._-]*(?:token|key|secret|password|passwd|auth|cookie|credential|bearer|private|signature)[A-Za-z0-9._-]*$/i;

const HEADERISH =
  /^([A-Za-z0-9-]*(?:token|key|secret|password|passwd|auth|cookie|credential|bearer|private|signature)[A-Za-z0-9-]*)\s*:\s*(.+)$/i;

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Keep `{env:NAME}` references, replace any literal text with `***`. */
export function maskLiteralKeepingRefs(value: string): string {
  if (value === "") return "";
  if (isOnlyEnvRefs(value)) return value;
  const refs = envRefs(value);
  if (refs.length === 0) return "***";
  return `*** (+ ${refs.map((name) => `{env:${name}}`).join(" ")})`;
}

/** Mask userinfo passwords and values of credential-looking query parameters. */
export function sanitizeUrl(raw: string): string {
  let out = raw;
  out = out.replace(
    /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/,
    (_match, scheme: string, user: string) => `${scheme}${user}:***@`,
  );
  out = out.replace(
    /([?&])([^=&#?\s]+)=([^&#\s]*)/g,
    (match, separator: string, key: string, value: string) => {
      const decodedKey = decodeSafe(key);
      if (!SENSITIVE_KEY.test(decodedKey) && !/^sig$/i.test(decodedKey)) return match;
      return `${separator}${key}=${maskLiteralKeepingRefs(decodeSafe(value))}`;
    },
  );
  return out;
}

/** Mask secrets passed as command-line arguments; returns whether anything was masked. */
export function sanitizeCommand(command: readonly string[]): { command: string[]; masked: boolean } {
  const out: string[] = [];
  let masked = false;

  for (let i = 0; i < command.length; i += 1) {
    const arg = command[i]!;

    const equals = arg.startsWith("-") ? arg.indexOf("=") : -1;
    if (equals > 0) {
      const flag = arg.slice(0, equals);
      const value = arg.slice(equals + 1);
      if (SENSITIVE_FLAG.test(flag) && !isOnlyEnvRefs(value)) {
        out.push(`${flag}=${maskLiteralKeepingRefs(value)}`);
        masked = true;
        continue;
      }
    }

    if (SENSITIVE_FLAG.test(arg)) {
      out.push(arg);
      const next = command[i + 1];
      if (next !== undefined && !(next.startsWith("-") && next.length > 1)) {
        if (isOnlyEnvRefs(next)) {
          out.push(next);
        } else {
          out.push("***");
          masked = true;
        }
        i += 1;
      }
      continue;
    }

    if (/^https?:\/\//i.test(arg)) {
      const sanitized = sanitizeUrl(arg);
      if (sanitized !== arg) masked = true;
      out.push(sanitized);
      continue;
    }

    const header = HEADERISH.exec(arg);
    if (header && !isOnlyEnvRefs(header[2]!)) {
      out.push(`${header[1]}: ${maskLiteralKeepingRefs(header[2]!)}`);
      masked = true;
      continue;
    }

    out.push(arg);
  }

  return { command: out, masked };
}

/** Best-effort redaction for free-form text such as runtime error messages. */
export function redactText(text: string): string {
  let out = text.replace(/https?:\/\/[^\s"'<>]+/g, (match) => sanitizeUrl(match));
  out = out.replace(/(--?[A-Za-z0-9._-]+)=([^\s"'&]+)/g, (match, flag: string, value: string) => {
    if (!SENSITIVE_FLAG.test(flag) || isOnlyEnvRefs(value)) return match;
    return `${flag}=${maskLiteralKeepingRefs(value)}`;
  });
  out = out.replace(/(--?[A-Za-z0-9._-]+)(\s+)([^\s"'&]+)/g, (match, flag: string, space: string, value: string) => {
    if (!SENSITIVE_FLAG.test(flag) || value.startsWith("-") || isOnlyEnvRefs(value)) return match;
    return `${flag}${space}***`;
  });
  return out;
}

/**
 * Sanitize JSONC text line-by-line before diffing so preview context lines do
 * not reveal unrelated secrets (sensitive JSON properties, URL query params,
 * and command-array arguments following a sensitive flag).
 */
export function sanitizeConfigPreview(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let pendingFlag = false;

  for (const line of lines) {
    let maskedLine = line.replace(
      /("((?:[^"\\]|\\.)*)"\s*:\s*")((?:[^"\\]|\\.)*)(")/g,
      (match, prefix: string, rawKey: string, value: string, suffix: string) => {
        const key = rawKey.replace(/\\(.)/g, "$1");
        if (!SENSITIVE_KEY.test(key) || value === "" || isOnlyEnvRefs(value)) return match;
        return `${prefix}${maskLiteralKeepingRefs(value)}${suffix}`;
      },
    );

    maskedLine = maskedLine.replace(/https?:\/\/[^\s"'<>]+/g, (match) => sanitizeUrl(match));

    let result = "";
    let last = 0;
    const stringToken = /"((?:[^"\\]|\\.)*)"/g;
    let match: RegExpExecArray | null;
    while ((match = stringToken.exec(maskedLine)) !== null) {
      const start = match.index;
      const end = stringToken.lastIndex;
      result += maskedLine.slice(last, start);

      const raw = match[1]!;
      const isKey = /^\s*:/.test(maskedLine.slice(end));
      let content = raw;

      if (!isKey) {
        if (pendingFlag) {
          pendingFlag = false;
          if (content !== "" && !isOnlyEnvRefs(content)) content = "***";
        } else {
          const equals = content.startsWith("-") ? content.indexOf("=") : -1;
          if (equals > 0) {
            const flag = content.slice(0, equals);
            const value = content.slice(equals + 1);
            if (SENSITIVE_FLAG.test(flag) && !isOnlyEnvRefs(value)) {
              content = `${flag}=${maskLiteralKeepingRefs(value)}`;
            }
          } else if (SENSITIVE_FLAG.test(content)) {
            pendingFlag = true;
          } else {
            const header = HEADERISH.exec(content);
            if (header && !isOnlyEnvRefs(header[2]!)) content = `${header[1]}: ${maskLiteralKeepingRefs(header[2]!)}`;
          }
        }
      }

      result += `"${content}"`;
      last = end;
    }
    result += maskedLine.slice(last);

    if (pendingFlag && (!line.includes('"') || /[\]}]\s*,?\s*$/.test(line) && !/^\s*"--/.test(line))) {
      pendingFlag = false;
    }
    out.push(result);
  }

  return out.join("\n");
}
