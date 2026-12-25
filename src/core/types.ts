/**
 * Core data types for the loadout report.
 *
 * Everything here is plain JSON-serializable data. Values that could contain
 * credentials are never stored raw on these types — see `SensitiveEntry`.
 */

export type Scope = "system" | "global" | "project";

export type LayerKind = "system" | "global" | "project-direct" | "project-dotopencode";

export interface ConfigLayer {
  /** Absolute path of the config file. */
  path: string;
  scope: Scope;
  kind: LayerKind;
}

export interface LoadedLayer extends ConfigLayer {
  /** Position in the merge order; higher wins. 0-based over existing files. */
  order: number;
  /** Parsed config object (undefined when the file failed to parse). */
  data?: Record<string, unknown>;
  /** Why the file could not be parsed, if it could not. */
  parseError?: string;
}

/** A credential-ish string entry (env var or HTTP header), safe to display. */
export interface SensitiveEntry {
  key: string;
  /**
   * Display value: `{env:NAME}` references are kept verbatim, any literal
   * part is replaced with `***`. Never contains the raw secret.
   */
  display: string;
  /** Variables referenced through `{env:NAME}`. */
  refs: string[];
  /** Referenced variables that are missing from the inspected environment. */
  unsetRefs: string[];
  /** True when the value has a literal (non-`{env:...}`) part. */
  literal: boolean;
  /** Heuristic: the key looks like a credential and the value is literal. */
  looksSensitive: boolean;
}

export interface McpSourceRef {
  path: string;
  scope: Scope;
  kind: LayerKind;
}

export interface PolicyMatch {
  effect: "allow" | "deny";
  rule: { action: string; resource: string; effect: "allow" | "deny" };
  source?: string;
}

export interface McpServer {
  name: string;
  type: "local" | "remote" | "unknown";
  disabled: boolean;
  command?: string[];
  cwd?: string;
  url?: string;
  codemode?: boolean;
  timeout?: number | Record<string, number>;
  protocol?: string;
  pool?: boolean;
  /** `false` when OAuth is explicitly disabled, otherwise the (sanitized) settings. */
  oauth: { enabled: boolean; entries: SensitiveEntry[] };
  environment: SensitiveEntry[];
  headers: SensitiveEntry[];
  /** Where the winning definition comes from. */
  source: McpSourceRef;
  /** Lower-precedence definitions replaced by the winning one. */
  overridden: McpSourceRef[];
  /** Defined in V1 shape (`mcp.<name>` directly) instead of `mcp.servers.<name>`. */
  legacyFormat: boolean;
  /** Live status from the running OpenCode service, when available. */
  runtimeStatus?: { status: string; error?: string };
  /** Matching policy statement for `mcp.use`, when one matched. */
  policy?: PolicyMatch;
}

export interface RuntimeServer {
  name: string;
  title?: string;
  status: { status: string; error?: string };
}

export interface RuntimeSkill {
  id: string;
  name?: string;
  path?: string;
  autoinvoke?: boolean;
}

export interface RuntimeCommand {
  name: string;
  description?: string;
}

export interface RuntimePluginSource {
  type: string;
  target?: string;
  version?: string;
  path?: string;
  outdated?: boolean;
  updating?: boolean;
}

export interface RuntimePlugin {
  id?: string;
  source: RuntimePluginSource;
  features?: Record<string, boolean>;
  state: { status: string; error?: string; ref?: string };
}

export interface RuntimeProject {
  directory: string;
  name?: string;
}

export interface RuntimeInfo {
  available: boolean;
  /** Why runtime data is unavailable. */
  reason?: string;
  url?: string;
  /** Directory the runtime reported for the request. */
  location?: string;
  servers: RuntimeServer[];
  skills: RuntimeSkill[];
  /** True when the skill list was fetched (servers may be available even if not). */
  skillsLoaded: boolean;
  commands?: RuntimeCommand[];
  plugins?: RuntimePlugin[];
  projects?: RuntimeProject[];
  commandsLoaded?: boolean;
  pluginsLoaded?: boolean;
  projectsLoaded?: boolean;
}

export interface SkillShadowRef {
  path: string;
  name: string;
  scope: Scope;
}

export interface Skill {
  /** Path-derived, case-sensitive skill ID. */
  id: string;
  /** Display name from frontmatter, defaults to the ID. */
  name: string;
  description?: string;
  /** Absolute path of the markdown file. */
  path: string;
  /** Source root the skill was discovered under. */
  sourceRoot: string;
  scope: Scope;
  origin: "claude" | "agents" | "opencode" | "config";
  format: "dir" | "flat";
  /** Whether the model sees this skill in its available list. */
  autoinvoke: boolean;
  disableModelInvocation?: boolean;
  hiddenFromModel: boolean;
  permission: {
    effect: "allow" | "ask" | "deny";
    rule?: { resource: string; effect: string };
  };
  /** Earlier definitions with the same ID that this one overrides. */
  shadowed: SkillShadowRef[];
  frontmatterError?: string;
  /** Full raw markdown file content (frontmatter + body). */
  content?: string;
  /** Matching policy statement for `skill.use`, when one matched. */
  policy?: PolicyMatch;
}

export interface AgentShadowRef {
  path: string;
  scope: Scope;
}

export interface AgentPermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

/** Agent definition discovered from markdown files or config `agents` records. */
export interface Agent {
  /** Effective agent ID: frontmatter `name` when present, else the path-derived ID. */
  id: string;
  /** ID derived from the file path (nested paths join with `/`). */
  pathId: string;
  /** Frontmatter `name` override, when set. */
  name?: string;
  description?: string;
  /** `primary`, `subagent`, or `all` (defaults to `primary`). */
  mode: string;
  model?: string;
  hidden: boolean;
  disabled: boolean;
  steps?: number;
  color?: string;
  /** Absolute path of the markdown file or config file. */
  path: string;
  sourceRoot: string;
  scope: Scope;
  /** `markdown` for agents/<name>.md files, `config` for opencode.json(c) `agents` entries. */
  origin: "markdown" | "config";
  /** Full markdown file content or JSON definition for config agents. */
  content: string;
  /** Markdown body (the agent's system prompt) or config `system` prompt. */
  body: string;
  frontmatterError?: string;
  /** Config file that declared this agent, for config-origin agents. */
  configPath?: string;
  /** Config agent permissions, when declared. */
  permissions?: AgentPermissionRule[];
  shadowed: AgentShadowRef[];
}

export interface PluginConfigSource {
  path: string;
  scope: Scope;
}

export type PluginState = "active" | "failed" | "configured" | "not loaded" | "discovered" | "removed";

export interface Plugin {
  id: string;
  sourceType: "builtin" | "package" | "local" | "sdk" | "config";
  sourceLabel: string;
  sourcePath?: string;
  /** Raw package target, local path, or config declaration target used by plugin actions. */
  target?: string;
  version?: string;
  state: PluginState;
  error?: string;
  features: string[];
  origin: "runtime" | "config" | "local";
  configPath?: string;
  scope?: Scope;
  optionsKeys?: string[];
  removed?: boolean;
  outdated?: boolean;
  updating?: boolean;
  shadowed?: PluginConfigSource[];
}

export interface CommandShadowRef {
  path: string;
  scope: Scope;
}

export interface Command {
  name: string;
  description?: string;
  template: string;
  agent?: string;
  model?: string;
  subagent?: boolean;
  subtask?: boolean;
  origin: "markdown" | "config" | "runtime";
  path?: string;
  scope?: Scope;
  content?: string;
  runtimeLoaded: boolean;
  frontmatterError?: string;
  shadowed: CommandShadowRef[];
}

export interface DefinitionLocation {
  path: string;
  scope: Scope;
}

export interface ProjectOverride {
  kind: "mcp" | "skill" | "agent";
  name: string;
  winner: DefinitionLocation;
  overridden: DefinitionLocation[];
}

export interface ProjectAddition {
  kind: "mcp" | "skill" | "agent";
  name: string;
  path: string;
  scope: Scope;
}

export interface DuplicateLocation {
  /** Project directory; omitted for global/system definitions. */
  project?: string;
  path: string;
  scope: Scope;
}

export interface DuplicateEntry {
  kind: "mcp" | "skill" | "agent";
  name: string;
  locations: DuplicateLocation[];
}

export interface ProjectOverview {
  directory: string;
  name?: string;
  isCurrent: boolean;
  exists: boolean;
  layers: Array<{ path: string; scope: Scope; kind: LayerKind }>;
  overrides: ProjectOverride[];
  additions: ProjectAddition[];
  duplicates: DuplicateEntry[];
}

export interface CrossProjectView {
  global: { mcp: string[]; skills: string[]; agents: string[] };
  projects: ProjectOverview[];
  duplicates: DuplicateEntry[];
}

export type DiagnosticLevel = "error" | "warn" | "info";

export interface Diagnostic {
  level: DiagnosticLevel;
  /** Stable identifier, e.g. `mcp.env.unset`. */
  code: string;
  message: string;
  /** Entity the diagnostic is about (server or skill name/ID). */
  entity?: string;
  /** Config file, skill file or source path involved. */
  path?: string;
}

export interface DiagnosticSummary {
  errors: number;
  warnings: number;
  info: number;
}

export interface Report {
  projectDir: string;
  generatedAt: string;
  layers: Array<ConfigLayer & { order: number; error?: string }>;
  mcp: McpServer[];
  skills: Skill[];
  agents: Agent[];
  plugins: Plugin[];
  commands: Command[];
  crossProject: CrossProjectView;
  runtime: RuntimeInfo;
  diagnostics: Diagnostic[];
  summary: DiagnosticSummary;
}
