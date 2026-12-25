import { isPlainObject } from "./jsonc.ts";
import { sanitizeCommand, sanitizeUrl } from "./redact.ts";
import { buildSensitiveEntries } from "./sensitive.ts";
import type { Diagnostic, LoadedLayer, McpServer, McpSourceRef } from "./types.ts";

export interface McpInventory {
  servers: McpServer[];
  diagnostics: Diagnostic[];
}

/** Non-server keys that may appear directly under `mcp` in V2. */
const KNOWN_MCP_KEYS = new Set(["servers", "timeout"]);
const TIMEOUT_KEYS = new Set(["startup", "catalog", "execution"]);
const PROTOCOLS = new Set(["auto", "legacy", "2026-07-28"]);

/**
 * Builds the merged MCP server inventory across all config layers.
 *
 * Merge rule (OpenCode V2): a higher-precedence definition replaces the whole
 * server object with the same name; nothing is deep-merged.
 */
export function buildMcpInventory(layers: LoadedLayer[], env: NodeJS.ProcessEnv): McpInventory {
  const diagnostics: Diagnostic[] = [];
  const byName = new Map<string, { server: McpServer; diagnostics: Diagnostic[] }>();

  for (const layer of layers) {
    if (!layer.data) continue;
    const mcp = layer.data.mcp;
    if (mcp === undefined) continue;
    if (!isPlainObject(mcp)) {
      diagnostics.push({
        level: "error",
        code: "mcp.invalid",
        message: `"mcp" must be an object`,
        path: layer.path,
      });
      continue;
    }

    const source: McpSourceRef = { path: layer.path, scope: layer.scope, kind: layer.kind };

    // V1 compatibility shape: servers sit directly under `mcp`.
    const legacyNames: string[] = [];
    for (const [name, def] of Object.entries(mcp)) {
      if (KNOWN_MCP_KEYS.has(name)) continue;
      if (isPlainObject(def) && (def.type === "local" || def.type === "remote" || "command" in def || "url" in def)) {
        legacyNames.push(name);
      }
    }

    const v2 = mcp.servers;
    if (v2 !== undefined && !isPlainObject(v2)) {
      diagnostics.push({
        level: "error",
        code: "mcp.invalid",
        message: `"mcp.servers" must be an object keyed by server name`,
        path: layer.path,
      });
    }
    const v2Entries: Array<[string, unknown]> = isPlainObject(v2) ? Object.entries(v2) : [];

    // Legacy definitions come first so a V2 definition with the same name in
    // the same file wins.
    const entries: Array<{ name: string; def: unknown; legacy: boolean }> = [
      ...legacyNames.map((name) => ({ name, def: mcp[name], legacy: true })),
      ...v2Entries.map(([name, def]) => ({ name, def, legacy: false })),
    ];

    for (const { name, def, legacy } of entries) {
      if (!isPlainObject(def)) {
        diagnostics.push({
          level: "error",
          code: "mcp.invalid",
          message: `MCP server "${name}" must be an object`,
          entity: name,
          path: layer.path,
        });
        continue;
      }

      const built = normalizeServer(name, def, source, legacy, layer.path, env);
      const existing = byName.get(name);
      // Higher precedence replaces the whole definition, but keeps the chain
      // of shadowed definitions for provenance.
      if (existing) built.server.overridden = [...existing.server.overridden, existing.server.source];
      byName.set(name, built);
    }
  }

  const servers: McpServer[] = [];
  for (const { server, diagnostics: own } of byName.values()) {
    // A legacy + V2 definition in the same file is the same layer, not an override.
    const overridden: McpSourceRef[] = [];
    for (const ref of server.overridden) {
      if (ref.path === server.source.path) continue;
      if (overridden[overridden.length - 1]?.path === ref.path) continue;
      overridden.push(ref);
    }
    server.overridden = overridden;
    diagnostics.push(...own);
    servers.push(server);
  }

  servers.sort((a, b) => a.name.localeCompare(b.name));
  return { servers, diagnostics };
}

function normalizeServer(
  name: string,
  def: Record<string, unknown>,
  source: McpSourceRef,
  legacy: boolean,
  layerPath: string,
  env: NodeJS.ProcessEnv,
): { server: McpServer; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const diag = (level: Diagnostic["level"], code: string, message: string) =>
    diagnostics.push({ level, code, message: `MCP server "${name}": ${message}`, entity: name, path: layerPath });

  if (legacy) {
    diag(
      "warn",
      "mcp.legacy-v1",
      `defined directly under "mcp" (V1 shape). Prefer mcp.servers["${name}"] for V2 configs.`,
    );
  }

  let type: McpServer["type"] = "unknown";
  if (def.type === "local" || def.type === "remote") {
    type = def.type;
  } else {
    diag(
      "error",
      "mcp.type.invalid",
      def.type === undefined
        ? `missing required "type" (expected "local" or "remote").`
        : `unsupported "type" ${JSON.stringify(def.type)} (expected "local" or "remote").`,
    );
  }

  let command: string[] | undefined;
  if (def.command !== undefined) {
    if (Array.isArray(def.command) && def.command.every((part) => typeof part === "string")) {
      command = [...(def.command as string[])];
    } else {
      diag("error", "mcp.command.invalid", `"command" must be an array of strings.`);
    }
  }
  if (type === "local" && (command === undefined || command.length === 0)) {
    if (def.command === undefined) diag("error", "mcp.command.missing", `local server has no "command" array.`);
    else if (command !== undefined && command.length === 0) diag("error", "mcp.command.missing", `local server "command" is empty.`);
  }

  let url: string | undefined;
  if (def.url !== undefined) {
    if (typeof def.url === "string") {
      url = def.url;
      try {
        const parsed = new URL(def.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          diag("error", "mcp.url.invalid", `"url" must use http or https (got ${parsed.protocol}).`);
        }
      } catch {
        diag("error", "mcp.url.invalid", `"url" is not a valid absolute URL.`);
      }
    } else {
      diag("error", "mcp.url.invalid", `"url" must be an absolute http(s) URL string.`);
    }
  }
  if (type === "remote" && def.url === undefined) {
    diag("error", "mcp.url.invalid", `remote server has no "url".`);
  }

  const sanitizedCommand = command !== undefined ? sanitizeCommand(command) : undefined;
  if (sanitizedCommand?.masked) {
    diag(
      "warn",
      "mcp.command.secret",
      `command contains a literal credential (masked in output); pass it via {env:NAME} or another secure mechanism.`,
    );
  }
  const sanitizedUrl = url !== undefined ? sanitizeUrl(url) : undefined;
  if (sanitizedUrl !== undefined && sanitizedUrl !== url) {
    diag(
      "warn",
      "mcp.url.secret",
      `URL contains a literal credential (masked in output); use {env:NAME} or header-based auth instead.`,
    );
  }

  let timeout: McpServer["timeout"];
  if (def.timeout !== undefined) {
    if (typeof def.timeout === "number") {
      if (Number.isInteger(def.timeout) && def.timeout > 0) timeout = def.timeout;
      else diag("warn", "mcp.timeout.invalid", `"timeout" must be a positive integer in milliseconds.`);
    } else if (isPlainObject(def.timeout)) {
      const normalized: Record<string, number> = {};
      for (const [key, value] of Object.entries(def.timeout)) {
        if (!TIMEOUT_KEYS.has(key)) {
          diag("warn", "mcp.timeout.invalid", `unknown timeout key "${key}" (expected startup, catalog or execution).`);
        }
        if (typeof value === "number" && Number.isInteger(value) && value > 0) normalized[key] = value;
        else diag("warn", "mcp.timeout.invalid", `timeout.${key} must be a positive integer in milliseconds.`);
      }
      timeout = normalized;
    } else {
      diag("warn", "mcp.timeout.invalid", `"timeout" must be a positive integer or an object of timeouts.`);
    }
  }

  let protocol: string | undefined;
  if (def.protocol !== undefined) {
    if (typeof def.protocol === "string" && PROTOCOLS.has(def.protocol)) protocol = def.protocol;
    else diag("warn", "mcp.protocol.invalid", `"protocol" must be one of auto, legacy or 2026-07-28.`);
  }

  const oauthRaw = def.oauth;
  const oauth: McpServer["oauth"] =
    oauthRaw === false
      ? { enabled: false, entries: [] }
      : { enabled: true, entries: buildSensitiveEntries(oauthRaw, { env }) };

  const server: McpServer = {
    name,
    type,
    disabled: def.disabled === true,
    command: sanitizedCommand?.command,
    cwd: typeof def.cwd === "string" ? def.cwd : undefined,
    url: sanitizedUrl,
    codemode: typeof def.codemode === "boolean" ? def.codemode : undefined,
    timeout,
    protocol,
    pool: typeof def.pool === "boolean" ? def.pool : undefined,
    oauth,
    environment: buildSensitiveEntries(def.environment, { env }),
    headers: buildSensitiveEntries(def.headers, { env }),
    source,
    overridden: [],
    legacyFormat: legacy,
  };

  return { server, diagnostics };
}
