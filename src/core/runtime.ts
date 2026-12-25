import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { isPlainObject } from "./jsonc.ts";
import type { ResolvedPaths } from "./paths.ts";
import { redactText } from "./redact.ts";
import type {
  RuntimeCommand,
  RuntimeInfo,
  RuntimePlugin,
  RuntimeProject,
  RuntimeServer,
  RuntimeSkill,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export interface RuntimeOptions {
  paths: ResolvedPaths;
  /** Skip runtime discovery entirely. */
  offline?: boolean;
  /** HTTP timeout for API calls. */
  timeoutMs?: number;
  /** Override the opencode executable (default `opencode` or `$OPENCODE_BIN`). */
  opencodeBin?: string;
}

export function unavailableRuntime(reason: string): RuntimeInfo {
  return { available: false, reason, servers: [], skills: [], skillsLoaded: false };
}

interface ServiceConnection {
  url: string;
  authorization: string;
}

async function connectService(options: RuntimeOptions): Promise<ServiceConnection | { reason: string }> {
  if (options.offline) return { reason: "offline" };

  const { paths } = options;
  const env = paths.env;
  const bin = options.opencodeBin ?? env.OPENCODE_BIN ?? "opencode";

  let url: string | undefined;
  try {
    const { stdout } = await execFileAsync(bin, ["service", "status"], {
      timeout: 1500,
      env,
    });
    url = /https?:\/\/[^\s]+/.exec(stdout)?.[0]?.replace(/\/+$/, "");
  } catch {
    url = undefined;
  }
  if (!url) return { reason: "OpenCode service is not reachable (`opencode service status` failed)" };

  let password: string | undefined;
  try {
    const service = JSON.parse(fs.readFileSync(path.join(paths.configDir, "service.json"), "utf8")) as unknown;
    if (isPlainObject(service) && typeof service.password === "string") password = service.password;
  } catch {
    password = undefined;
  }
  if (!password) return { reason: `service password not found in ${path.join(paths.configDir, "service.json")}` };

  return {
    url,
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
  };
}

export interface RuntimeTools {
  available: boolean;
  reason?: string;
  servers: Record<string, { tools: Array<{ name: string; description: string }> }>;
}

/** Fetch MCP tool catalogs from the server plugin's RPC (`mcpTools`). */
export async function fetchMcpTools(options: RuntimeOptions): Promise<RuntimeTools> {
  const connection = await connectService(options);
  if ("reason" in connection) return { available: false, reason: connection.reason, servers: {} };

  const timeoutMs = options.timeoutMs ?? 5000;
  const query = `location[directory]=${encodeURIComponent(options.paths.projectDir)}`;
  try {
    const response = await fetch(`${connection.url}/api/rpc/opencode-loadout/mcpTools?${query}`, {
      method: "POST",
      headers: {
        Authorization: connection.authorization,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ input: {} }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const body: unknown = await response.json();
        if (isPlainObject(body) && typeof body.message === "string") detail = body.message;
      } catch {
        // keep HTTP status
      }
      const unavailable =
        response.status === 404 || /rpc is unavailable|rpc\.unavailable|unknown method|not found|not registered/i.test(detail);
      const hint = unavailable
        ? ' — the opencode-loadout server plugin may not be loaded; run "opencode service restart" and reopen the TUI'
        : "";
      return { available: false, reason: `MCP tools RPC failed: ${detail}${hint}`, servers: {} };
    }
    const payload: unknown = await response.json();
    const output = isPlainObject(payload) && isPlainObject(payload.output) ? payload.output : undefined;
    return { available: true, servers: parseToolsServers(output?.servers) };
  } catch (error) {
    return {
      available: false,
      reason: `MCP tools RPC failed: ${error instanceof Error ? error.message : String(error)}`,
      servers: {},
    };
  }
}

export function parseToolsServers(raw: unknown): Record<string, { tools: Array<{ name: string; description: string }> }> {
  const out: Record<string, { tools: Array<{ name: string; description: string }> }> = {};
  if (!isPlainObject(raw)) return out;
  for (const [server, value] of Object.entries(raw)) {
    if (!isPlainObject(value) || !Array.isArray(value.tools)) continue;
    const tools: Array<{ name: string; description: string }> = [];
    for (const tool of value.tools) {
      if (!isPlainObject(tool) || typeof tool.name !== "string") continue;
      tools.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
      });
    }
    out[server] = { tools };
  }
  return out;
}

/**
 * Best-effort live view of the running OpenCode service for `projectDir`.
 *
 * Reads server status from `GET /api/mcp` and the runtime's loaded skill list
 * from `GET /api/skill`. The service URL comes from `opencode service status`
 * and the password from `<config>/service.json` (HTTP basic auth, user
 * `opencode`). Anything failing degrades to `{ available: false, reason }`.
 */
export async function fetchRuntime(options: RuntimeOptions): Promise<RuntimeInfo> {
  const connection = await connectService(options);
  if ("reason" in connection) return unavailableRuntime(connection.reason);

  const { paths } = options;
  const timeoutMs = options.timeoutMs ?? 2500;
  const { url, authorization } = connection;
  const query = `location[directory]=${encodeURIComponent(paths.projectDir)}`;

  const getJson = async (endpoint: string): Promise<unknown> => {
    const response = await fetch(`${url}${endpoint}?${query}`, {
      headers: { Authorization: authorization, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`${endpoint} responded HTTP ${response.status}`);
    return response.json();
  };

  let mcpPayload: unknown;
  try {
    mcpPayload = await getJson("/api/mcp");
  } catch (error) {
    return unavailableRuntime(`could not query ${url}/api/mcp: ${error instanceof Error ? error.message : String(error)}`);
  }

  let skills: RuntimeSkill[] = [];
  let skillsLoaded = false;
  try {
    skills = parseRuntimeSkills(await getJson("/api/skill"));
    skillsLoaded = true;
  } catch {
    skillsLoaded = false;
  }

  const location =
    isPlainObject(mcpPayload) && isPlainObject(mcpPayload.location) && typeof mcpPayload.location.directory === "string"
      ? mcpPayload.location.directory
      : undefined;

  const [commandsResult, pluginsResult, projectsResult] = await Promise.allSettled([
    getJson("/api/command"),
    getJson("/api/plugin"),
    getJson("/api/project"),
  ]);

  return {
    available: true,
    url,
    location,
    servers: parseRuntimeServers(mcpPayload),
    skills,
    skillsLoaded,
    ...(commandsResult.status === "fulfilled"
      ? { commands: parseRuntimeCommands(commandsResult.value), commandsLoaded: true }
      : { commands: [], commandsLoaded: false }),
    ...(pluginsResult.status === "fulfilled"
      ? { plugins: parseRuntimePlugins(pluginsResult.value), pluginsLoaded: true }
      : { plugins: [], pluginsLoaded: false }),
    ...(projectsResult.status === "fulfilled"
      ? { projects: parseRuntimeProjects(projectsResult.value), projectsLoaded: true }
      : { projects: [], projectsLoaded: false }),
  };
}

export function parseRuntimeServers(payload: unknown): RuntimeServer[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return [];
  const servers: RuntimeServer[] = [];
  for (const item of payload.data) {
    if (!isPlainObject(item) || typeof item.name !== "string") continue;
    const rawStatus = isPlainObject(item.status) ? item.status : {};
    const status = typeof rawStatus.status === "string" ? rawStatus.status : "unknown";
    servers.push({
      name: item.name,
      title: typeof item.title === "string" ? item.title : undefined,
      status: {
        status,
        error: typeof rawStatus.error === "string" ? redactText(rawStatus.error) : undefined,
      },
    });
  }
  return servers;
}

export function parseRuntimeSkills(payload: unknown): RuntimeSkill[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return [];
  const skills: RuntimeSkill[] = [];
  for (const item of payload.data) {
    if (!isPlainObject(item) || typeof item.id !== "string") continue;
    skills.push({
      id: item.id,
      name: typeof item.name === "string" ? item.name : undefined,
      path: typeof item.path === "string" ? item.path : undefined,
      autoinvoke: typeof item.autoinvoke === "boolean" ? item.autoinvoke : undefined,
    });
  }
  return skills;
}


export function parseRuntimeCommands(payload: unknown): RuntimeCommand[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return [];
  const out: RuntimeCommand[] = [];
  for (const item of payload.data) {
    if (!isPlainObject(item) || typeof item.name !== "string") continue;
    out.push({
      name: item.name,
      ...(typeof item.description === "string" ? { description: item.description } : {}),
    });
  }
  return out;
}

export function parseRuntimePlugins(payload: unknown): RuntimePlugin[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)) return [];
  const out: RuntimePlugin[] = [];
  for (const item of payload.data) {
    if (!isPlainObject(item) || !isPlainObject(item.source) || !isPlainObject(item.state)) continue;
    if (typeof item.source.type !== "string" || typeof item.state.status !== "string") continue;
    const source: RuntimePlugin["source"] = { type: item.source.type };
    if (typeof item.source.target === "string") source.target = item.source.target;
    if (typeof item.source.version === "string") source.version = item.source.version;
    if (typeof item.source.path === "string") source.path = item.source.path;
    if (item.source.outdated === true) source.outdated = true;
    if (item.source.updating === true) source.updating = true;
    const features: Record<string, boolean> = {};
    if (isPlainObject(item.features)) {
      for (const [key, value] of Object.entries(item.features)) {
        if (value === true) features[key] = true;
      }
    }
    const state: RuntimePlugin["state"] = { status: item.state.status };
    if (typeof item.state.error === "string") state.error = redactText(item.state.error);
    if (typeof item.state.ref === "string") state.ref = item.state.ref;
    out.push({
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      source,
      features,
      state,
    });
  }
  return out;
}

export function parseRuntimeProjects(payload: unknown): RuntimeProject[] {
  const list = Array.isArray(payload)
    ? payload
    : isPlainObject(payload) && Array.isArray(payload.data)
      ? payload.data
      : [];
  const out: RuntimeProject[] = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const directory =
      typeof item.canonical === "string"
        ? item.canonical
        : typeof item.directory === "string"
          ? item.directory
          : undefined;
    if (!directory) continue;
    out.push({ directory, ...(typeof item.name === "string" ? { name: item.name } : {}) });
  }
  return out;
}
