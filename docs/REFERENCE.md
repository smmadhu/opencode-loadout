# opencode-loadout

One place to see and manage your OpenCode **loadout**: MCP servers, skills, where each
definition comes from, and what is wrong with it.

> Status: **steps 1–3 — core + CLI + OpenCode TUI plugin, read-only and safe edits
> (prototype)**. Next: loadouts/presets; see [Roadmap](#roadmap).

## What it does today

- **OpenCode TUI page** (`/loadout` slash command + command palette): MCP, Skills, Agents,
  Plugins, Commands, Projects and Doctor tabs with a master/detail view, live status from
  the TUI data store, inline live search (auto-filters while you type), mouse-wheel/
  touchpad scrolling (list and details), keyboard navigation, edit actions and manual
  refresh. Skill/agent details include their full markdown or JSON content; skill actions
  can open `SKILL.md` in `$EDITOR`; the MCP detail header shows the server's total
  advertised tool count. See [TUI plugin](#tui-plugin-loadout).
- **Safe edits** (CLI + TUI): enable/disable, add, edit and remove MCP servers and skills
  with validation, redacted diff preview before saving, backups with list/restore/undo,
  atomic writes and comment-preserving JSONC updates. Symlinked config/SKILL.md files are
  written through to their target. See [Editing](#editing-cli--tui).
- **MCP server tools**: the TUI detail pane lists every tool exposed by a connected
  server (count + name/description, scrollable) with live tool filtering, a
  descriptions collapse toggle, per-tool permission status (`allow`/`ask`/`deny`) and
  policy blocks; MCP rows show the loaded tool count. `loadout tools [server]` prints the
  same catalog from the CLI. See [MCP tools](#mcp-tools).
- **Runtime actions**: connect, disconnect and retry MCP servers from the TUI actions
  menu (OAuth sign-in still hands off to `/mcps`).
- **Policy awareness**: `mcp.use` / `skill.use` policies are evaluated with OpenCode's
  precedence, so `doctor` and the TUI explain blocked servers/skills instead of reporting
  them as missing. See [Policies](#policies).

- **MCP inventory**: every server with its type (`local` / `remote`), command or URL,
  disabled state, flags (`codemode`, `timeout`, `protocol`, `pool`), and **live status**
  (`connected`, `failed`, `needs auth`, `pending`, `not loaded`) from the running OpenCode
  service for the current project directory.
- **Skill inventory**: every skill OpenCode discovers on disk — native, `.claude`/`.agents`
  compat, project ancestors, and config `skills` entries — with ID, display name,
  description, format (`SKILL.md` dir vs flat `.md`), scope, autoinvoke state, permission
  effect, full SKILL.md content, and **shadowed duplicates** (which definition wins and
  which ones it replaces).
- **Agent inventory**: markdown files under `agents/`, `agent/`, `mode/`, `modes/` plus
  JSON-defined `agents` records from `opencode.json(c)`, with path-derived or
  `name`-overridden ID, description, mode, model, hidden/disabled flags, steps, color,
  permissions, content and shadowing.
- **Plugins and commands**: active/failed plugins with source, features and update
  state; markdown/config/runtime commands with templates and runtime status.
- **Cross-project view**: compares every project known to the running OpenCode service
  against the global baseline — which projects override global MCP servers, skills or
  agents, what they add locally, and where duplicate definitions live.
- **Provenance**: the config file each MCP server comes from, and when a higher-precedence
  config overrides it (OpenCode replaces the **whole** server object, not a merge).
- **`doctor`**: validates types against OpenCode V2 rules, flags unset `{env:NAME}`
  references, literal credentials, disabled/legacy entries, missing skill descriptions,
  invalid frontmatter, non-portable IDs, permission-hidden skills, shadowed skills, and
  cross-checks disk state with what the running service actually loaded.
- **Safe output**: values in `environment`, `headers` and `oauth` that are not bare
  `{env:NAME}` references are masked as `***`; URLs with credential-looking query
  parameters/userinfo are masked; command arguments following sensitive flags
  (`--token`, `--api-key`, …) are masked; edit diff previews redact secrets in untouched
  context lines. Resolved environment variable values and inline secrets never appear in
  human or JSON output.
- **Machine-readable**: `--json` on everything, meaningful exit codes (`doctor` exits 1 on
  errors; `--strict` also fails on warnings), `--offline` to skip runtime calls.

## Usage

```sh
# from this repo (no build step; Bun runs the TypeScript directly)
bun run loadout                       # inventory for the current directory (defaults to list)
bun run loadout list mcp              # MCP servers only
bun run loadout list skills           # skills only
bun run loadout list agents           # markdown + JSON-defined agents
bun run loadout list plugins          # active/failed plugins, source, features
bun run loadout list commands         # markdown/config/runtime commands
bun run loadout list projects         # cross-project overrides/additions/duplicates
bun run loadout plugins               # shortcut for `list plugins` (also commands/projects)
bun run loadout list --json           # full inventory as JSON
bun run loadout list --global         # system + global config only
bun run loadout doctor                # errors + warnings (info hidden; add --all to see it)
bun run loadout doctor --strict       # CI mode: warnings are failures
bun run loadout doctor --json         # diagnostics + counts as JSON
bun run loadout tools                 # tools exposed by connected MCP servers
bun run loadout tools rea --json      # one server's tools, as JSON
bun run loadout backups               # list saved edit backups
bun run loadout backups restore --dry-run  # preview restoring the newest backup
bun run loadout backups restore <id>  # restore a specific backup
bun run loadout backups undo          # restore the newest backup
bun run loadout --offline             # skip the running OpenCode service
bun run loadout --project ~/code/app  # inspect another project
```

Once linked (`bun link`), `loadout` / `opencode-loadout` are available directly.

Global flags: `--project <dir>`, `--global`, `--json`, `--offline`, `--strict`, `--all`,
`--no-color`, `-h`/`--help`, `-v`/`--version`.

### Example

```text
$ loadout list mcp
OpenCode loadout · ~/projects/app
  config:
    global           ~/.config/opencode/opencode.json
    project/.opencode ./opencode.jsonc
  runtime: live at http://127.0.0.1:49374 · location ~/projects/app

MCP servers (2)
  chrome-devtools  local  global   ✓ connected
      $ npx -y chrome-devtools-mcp@latest --isolated --no-usage-statistics
  rea              local  project  ○ disabled
      $ /usr/local/bin/node .../rea mcp
      env REA_API_KEY={env:REA_API_KEY}
      overrides ~/.config/opencode/opencode.json
```

```text
$ loadout doctor
OpenCode loadout doctor · ~/projects/app
  ...
  ✗ error mcp.runtime.failed   MCP server "sentry" failed to connect: request timed out
  ! warn  mcp.env.unset        MCP server "rea": environment variable REA_TOKEN referenced
                               by environment.REA_TOKEN is not set in this environment; it
                               expands to an empty string.
  ! warn  mcp.auth.needed      MCP server "linear" needs authentication. Run /mcps in
                               OpenCode (or "opencode mcp auth linear") to sign in.

1 error · 2 warnings · 0 info
```

## TUI plugin (`/loadout`)

The plugin lives in `src/tui/` and exposes `./tui` via `package.json` `exports`. The same
package also has a server part (`src/server.ts` + `src/rpc.ts`) that exposes the MCP tool
catalog to the TUI and CLI over OpenCode plugin RPC.

> After first installing/updating the plugin or its dependencies, restart your OpenCode
> TUI (and `opencode service restart` for the shared background service) once so the
> server part and module graph reload. Subsequent config/skill changes still apply live.

**Load it locally** (OpenCode discovers plugin directories under
`~/.config/opencode/plugins/` and `<project>/.opencode/plugins/`):

```sh
# available in every project
ln -s /path/to/opencode-loadout ~/.config/opencode/plugins/opencode-loadout

# this repo already ships a project-local symlink for development:
# .opencode/plugins/opencode-loadout -> ../..
```

Alternatively add the repo path to `cli.json` (`"plugins": ["/path/to/opencode-loadout"]`)
or, once published as a package, add it via `opencode plugin add opencode-loadout`.

**Use it**: run `opencode`, type `/loadout` (or pick **Loadout: MCP servers, skills &
doctor** from the command palette), and press Enter. `esc` returns to the previous route.

| Key | Action |
| --- | --- |
| `1`–`7` | Switch to MCP / Skills / Agents / Plugins / Commands / Projects / Doctor |
| `←` / `→` or `tab` / `shift+tab` | Previous / next tab (arrow keys switch tabs on the page; in search they move the text cursor) |
| `↑`/`↓` or `k`/`j` | Move selection (wraps) |
| `PgUp`/`PgDn` or `ctrl+u`/`ctrl+d` | Move by a page |
| `home` / `end` | Jump to first / last item |
| `/` | Open inline search for the active tab; list auto-filters on every keystroke |
| `f` | Filter the MCP tools list in the detail pane (MCP tab, live as you type) |
| `c` | Collapse/expand MCP tool descriptions |
| `enter` / `esc` (in search) | Close search keeping the filter (then `x` clears it) |
| `x` | Clear the tool filter (MCP tab) or the active list filter |
| `u` | Undo last change: preview and restore the newest backup |
| `o` | Projects tab: toggle showing only projects with overrides |
| `enter` | Actions for the selected MCP server, skill, plugin or project |
| `a` | Add an MCP server or skill (guided wizard with diff preview) |
| `t` | Quick toggle: MCP enabled/disabled, or skill autoinvoke on/off (diff preview first) |
| `[` / `]` | Scroll the details pane up / down (or use the mouse wheel/touchpad) |
| `r` | Re-read config/skills from disk and resync live data |
| `esc` | Back to the previous route |

Search matches IDs, names, descriptions, paths, modes, models and markdown content
(case-insensitive substring) across MCP, Skills, Agents and Doctor lists; the tab label
shows `shown/total` while filtering.

Mouse wheel / touchpad scrolling works over the list (moves selection and scrolls the
window) and over the detail pane (scrolls long descriptions, markdown content and
messages; the pane header shows `start–end of total` while scrollable). Clicking a row
selects it; clicking a tab switches tabs.

What the page shows:

- **Header**: project directory, live indicator, summary counts, last refresh time.
- **MCP tab**: each server with a colored status glyph, type, live status and loaded tool
  count; the detail header shows the selected server's total advertised tools (or
  `shown/total` while filtering) alongside the line-position indicator. The detail pane
  shows command/URL, source config + scope, flags, masked environment/headers/oauth
  (unset references and literal secrets highlighted), overridden definitions, diagnostics,
  the server's **tools** (count, then a bullet per tool with its permission status
  `allow`/`ask`/`deny` or `policy deny`, matching rule/policy line when relevant, and its
  description indented below; filter with `f`, hide descriptions with `c`, scroll with the
  wheel or `[`/`]`) and a sign-in hint for `needs auth` servers (run `/mcps` or
  `opencode mcp auth <name>`).
  Servers blocked by `mcp.use` policy show `⊘ blocked by policy` and the matching rule.
- **Skills tab**: every discovered skill with advertised/hidden/denied/ask state, scope,
  shadowing count; details show description, path, source root, origin/format, permission
  rule, shadowed definitions, diagnostics and the full `SKILL.md` markdown (scrollable).
- **Agents tab**: markdown and JSON-config agents with mode/scope/hidden/disabled state
  (and a `config` origin badge in details); details show description, path/source,
  model/steps/color, permissions, shadowed definitions, diagnostics and the full markdown
  or JSON definition. Actions cover editing in `$EDITOR`, read-only viewing, field edits,
  hidden/disabled toggles, removal and the add wizard.
- **Plugins tab**: runtime plugins (active/failed with error, plus update-available /
  updating state) combined with config declarations and locally discovered
  `plugin/`/`plugins/` entries; details show source type/label/path, features, config
  provenance, options keys, shadowed declarations and plugin diagnostics. Actions:
  check/update package plugins, enable/remove the config declaration (with the diff-preview
  dialog), and reload plugins/config by rebuilding loaded locations.
- **Commands tab**: markdown commands (`command/`/`commands/`), config `commands` and
  runtime built-ins; details show origin/scope/path, agent/model/subagent/subtask,
  shadowed definitions, diagnostics and the full markdown/template. Actions cover editor
  handoff for markdown/templates, read-only viewing, copying the slash name, editing
  config command fields, removing commands and the add-config-command wizard.
- **Projects tab**: every project known to the running service (plus the current one) with
  its own config files, global baseline, overrides of global servers/skills/agents (with
  both winner and overridden paths), local additions and duplicate locations. `o`
  toggles “only projects with overrides”; actions jump to that project's Loadout, open
  its project config (in `$VISUAL`/`$EDITOR`, or a scrollable viewer when unset), filter
  overrides, or refresh the project registry.
- **Doctor tab**: all diagnostics sorted errors → warnings → info; details show the full
  message, entity and path. The list is searchable like the other tabs.

Live data comes from the TUI store (`context.data.location.mcp.server.list()` and
`skill.list()`, kept fresh by `mcp.status.changed` / `skill.updated` events); the disk
report is rebuilt from the same core as the CLI on open, on `config.updated` /
`skill.updated`, on edit actions, and on `r`.

### TUI actions (step 3)

Press `enter` on a selected item:

- **MCP server**: Connect / Disconnect / Retry / Reconnect in the running service
  (context-aware: `connected` offers Disconnect + Reconnect, `failed` offers Retry +
  Disconnect, `needs_auth` hands off to `/mcps`, others offer Connect), Enable/Disable
  (`disabled: true` in its config layer), Edit URL (remote) or command (local) while
  keeping other fields, Filter tools, Hide/Show tool descriptions, Remove (warns if a
  lower-precedence definition will become active).
- **Skill**: Hide/Show from model (`metadata.opencode/autoinvoke`), Edit description
  (frontmatter, body untouched), Open `SKILL.md` in `$VISUAL`/`$EDITOR` (auto-detects
  `nano`, `vim`, `nvim` or `vi` when unset; falls back to a clearly labelled scrollable
  read-only viewer with a warning when no editor exists), View `SKILL.md` read-only,
  Remove (backs up the skill directory/file).
- **Agent**: Open the markdown (or config file for JSON-defined agents) in the editor,
  View markdown/definition read-only, Edit description/mode/model, toggle hidden/disabled,
  Remove (markdown files are backed up and restorable; config entries are removed with a
  diff preview). `a` opens an add-agent wizard (scope, ID/path, description, mode, model)
  that creates a markdown agent.
- **Command**: Open markdown in the editor (markdown commands) or edit a config command's
  template in the editor via a temporary file (changes are applied only after the diff
  preview), View markdown/template read-only, Copy slash name (`/name`) to the clipboard
  (OSC52), Edit description/agent/model for config commands, Remove config or markdown
  commands, and `a` adds a config command (scope, name, template, description, agent).
- **Plugin**: Check for package update / Update plugin (package plugins only), Enable in
  config or Remove from config (directive add/remove in `plugins`, preserving JSONC
  comments/backups and using the diff preview), Reload plugins & config (rebuilds loaded
  locations; cancels pending permissions/forms).
- **Project**: Jump to project's Loadout (switches the page's active project directory
  and reloads live data), Open project config (chooses among multiple config files; uses
  `$VISUAL`/`$EDITOR` or auto-detected `nano`/`vim`/`nvim`/`vi`, falling back to a
  read-only scrollable viewer), toggle only projects with overrides, refresh project
  registry.
- **Every edit** (including `t` and add wizards) runs a **dry-run first** and shows a
  custom JSX confirm dialog with the redacted diff (scrollable with `↑↓`/`j`/`k`/`PgUp`/
  `PgDn`), summary, warnings and backup note; `enter`/`y` applies, `esc`/`n` cancels.
  Backups are recorded in a manifest so `u` (or `loadout backups undo`) can restore the
  last change — and restoring backs up the current state first, so undo is reversible.
- **`a`** opens an add wizard: scope (project/global), then for MCP a template (Context7,
  Sentry, custom remote URL, custom local command) or for skills an ID/name/description
  prompt, followed by the diff preview dialog.

After any edit the page refreshes immediately, the config watcher reloads OpenCode live,
and the result (plus warnings) appears as a toast.

## Editing (CLI + TUI)

All edits go through `src/core/edit.ts`:

- **JSONC config edits** use `jsonc-parser` `modify`/`applyEdits`, so comments, unrelated
  keys and formatting outside the edited property are kept. A higher-precedence definition
  still replaces the whole server object; editing a legacy `mcp.<name>` server migrates it
  to `mcp.servers.<name>`. Symlinked files are resolved to their real target before the
  atomic rename, so the symlink stays a symlink and the dotfiles copy receives the change.
- **Validation before writing**: the new definition is checked with the same rules as
  `doctor`; the resulting JSONC is re-parsed before anything touches disk.
- **Atomic writes** (temp file in the same directory + rename, preserving file mode) and
  **backups** before every change:
  - config files: `<file>.loadout-bak.<timestamp>` next to the file
  - skill frontmatter edits: `<config>/loadout-backups/skills/<timestamp>/<id>-SKILL.md`
  - skill removals: full skill directory/file copied under
    `<config>/loadout-backups/skills/<timestamp>/`
  - agent/command markdown edits and removals:
    `<config>/loadout-backups/agents/<timestamp>/` and
    `<config>/loadout-backups/commands/<timestamp>/`
  - every backup is also recorded in `<config>/loadout-backups/entries/<id>.json` with its
    target, kind, scope, label and summary. `loadout backups [list]` lists manifest entries
    plus legacy `<file>.loadout-bak.<timestamp>` files; `loadout backups restore [id]`
    (or `undo`) previews the redacted diff, restores the file/directory atomically and
    snapshots the current state first. `--dry-run` previews without writing. Project-scoped
    backups are filtered to the current `--project` for list/undo (global backups remain
    visible); an explicit backup id can still be restored across projects.
- **Scope rules**: `mcp add` / `skill add` default to the project config inside the
  current project (existing project config in the project directory, else
  `.opencode/opencode.json` / `.opencode/skills/<id>/SKILL.md`). Ancestor configs (e.g.
  `../.opencode/opencode.json`) are never used as a write target for project scope.
  `--global` writes to `~/.config/opencode`. `edit`/`remove` act on the winning
  definition's layer by default; MCP `edit`/`remove`/`enable`/`disable` accept `--global`
  to target the global layer explicitly (with a warning if it is shadowed).
- **Command editing** in the TUI quotes arguments when showing the existing command and
  parses them back with POSIX-style quoting, so `["node", "my server.js"]` round-trips
  unchanged. Diffs shown by the CLI/TUI are redacted before preview (URLs, sensitive JSON
  properties, command-flag values, header values) so untouched context lines cannot leak
  unrelated secrets.
- **Warnings** are returned when a removal reveals lower-precedence definitions, when
  editing a shadowed layer, or when a permission rule still hides a skill.
- **`--dry-run`** prints the diff and writes nothing; `--json` returns
  `{ ok, dryRun, summary, changes: [{ file, scope, created, changed, backupPath?, diff }], warnings }`.

CLI commands:

```sh
# MCP
loadout mcp add context7 --global --url https://mcp.context7.com/mcp
loadout mcp add local-one -- npx -y @modelcontextprotocol/server-everything
loadout mcp add local-two --env LOG_LEVEL=debug --env API_KEY='{env:MY_KEY}' -- node server.js
loadout mcp edit context7 --header CONTEXT7_API_KEY='{env:CONTEXT7_API_KEY}'
loadout mcp edit local-one -- npx -y other-mcp
loadout mcp disable rea --dry-run
loadout mcp enable rea
loadout mcp remove context7 --global

# Skills
loadout skill add release-notes --name "Release Notes" --description "Prepare release notes" --body "# Steps"
loadout skill add global-one --global --description "Global skill" --disable
loadout skill edit release-notes --description "Updated description" --disable
loadout skill edit release-notes --enable
loadout skill remove release-notes --dry-run

# Backups / undo
loadout backups
loadout backups restore --dry-run
loadout backups restore <id>
loadout backups undo
```

`--env` and `--header` are repeatable `KEY=VALUE` flags. For `mcp add`, `--url` creates a
remote server and `-- <command...>` a local one; for `mcp edit` they switch/update the
type while keeping existing environment/headers/timeout fields. Editing `--env`/`--header`
merges entries into the existing map. Use `{env:NAME}` in values so secrets stay out of
config files.

## MCP tools

The plugin's server part registers an RPC method `mcpTools` that groups OpenCode's
registered tools by MCP server namespace and returns `{ name, description }` for each.

- **TUI**: the MCP detail pane shows `tools (N)` (or `tools (shown/total)` while
  filtering) followed by a bullet per tool (`• name · status`) with the description
  wrapped and indented underneath; use the wheel, touchpad, or `[`/`]` to scroll long
  lists. `f` opens an inline live tool filter (matches tool names and descriptions), `c`
  toggles descriptions, and `x` clears the tool filter. MCP list rows include the loaded
  tool count (`rea · 288 tools`). Tools load when the page opens, on refresh, after
  edits, and ~1.2s after `mcp.status.changed` (servers register tools as they connect;
  the page also retries once shortly after mounting). If the server part is not loaded,
  the detail pane explains the failure.
- **Permissions/policy per tool**: effective tool names follow OpenCode's
  `<namespace>_<tool>` form. `permissions` entries with `action: "tool.use"` (resource
  `<tool>:<input>`; `server_*`, `server_*:*` and exact names are matched on the tool side)
  and legacy `permission` maps are evaluated last-match-wins across config layers, giving
  each tool `allow`/`ask`/`deny` plus the matching rule. `tool.use` policies (and a
  server-level `mcp.use` deny) override the status with `policy deny` and show the rule
  source.
- **CLI**: `loadout tools [server] [--json]` calls the same RPC over the running service.
  Without a server argument it lists every connected server; with one it filters (matches
  the configured name or normalized namespace). Non-`allow` tools include their
  permission/policy status (and rule). Requires the plugin's server part to be loaded by
  the service; if the RPC is unavailable the error explicitly suggests
  `opencode service restart`.

## Policies

`policies` (and legacy `experimental.policies`) statements for `mcp.use` and `skill.use`
are evaluated the way OpenCode documents them:

- **Precedence** (broader wins, opposite of ordinary settings): macOS managed
  preferences plist → system config → global config → project direct `opencode.json(c)`
  (outer directories beat inner) → project `.opencode/opencode.json(c)` (outer beats inner).
- **Within one file**, statements keep written order and the last matching statement wins;
  native `policies` comes after `experimental.policies`. Legacy `integration.use`
  resources prefixed with `mcp:` or `skill:` are converted to `mcp.use` / `skill.use`.
- Wildcards `*` and `?` match whole values; no match means allowed.
- A denied MCP server or skill shows `⊘ blocked by policy` in the TUI, gets a
  `mcp.policy.denied` / `skill.policy.denied` diagnostic, and is skipped by runtime
  "missing" checks (OpenCode removes it, so its absence is expected). Invalid statements
  produce `policy.invalid` warnings.
- Console workspace policies are delivered over the network and are not read from local
  files by this prototype.

## Agents (markdown)

Agent files are discovered as `agents/**/*.md` under:

1. system `agents/` (lowest)
2. global `<config>/agents/`
3. project `.opencode/agents/` for each ancestor directory from root down to the project

A nested path becomes the agent ID (`team/reviewer.md` → `team/reviewer`); a non-empty
frontmatter `name` overrides the path-derived ID (the original path ID is shown as
`file id`). Frontmatter read: `name`, `description`, `mode` (defaults to `primary`),
`model`, `hidden`, `disabled`, `steps`, `color`; the markdown body is the agent prompt.
Higher-precedence files with the same ID shadow earlier ones. `mode/` and `modes/` files
are forced to `mode: primary`. JSON-defined `agents` in `opencode.json(c)` are also
listed (origin `config`); a config entry merges over a markdown/built-in agent of the
same ID (fields present in config win, including `system`, `permissions`, `model`,
`hidden`, `disabled`) and is shadowed/merged according to config-layer precedence.

## Plugins and commands

- **Plugins**: runtime `plugin.list` state/source/features are merged with config
  `plugins` entries (`"pkg"`, `{ package, options }`, and `"-pkg"` remove directives)
  and local `plugin/` / `plugins/` files or directories. Failed runtime plugins produce
  `plugin.failed` errors; config/local entries not loaded by the running service produce
  `plugin.config.unloaded` / `plugin.local.unloaded` warnings. Options are shown by key
  name only; failed-plugin errors are redacted.
- **Commands**: markdown files under `command/` and `commands/` (`**/*.md`, frontmatter
  `description`, `agent`, `model`, `subagent`, `subtask`; body is the template), config
  `commands` records, and runtime commands (built-ins/plugin commands) are merged by name
  with config/markdown precedence and shadowing. Missing runtime commands warn with
  `command.runtime.missing`.
- **Cross-project view**: `loadout list projects` / `loadout projects` and the TUI
  Projects tab build each project's inventory and compare project-owned definitions
  (files inside the project directory) against the global baseline. The view lists
  overrides with winner + overridden paths, project additions, and duplicate locations
  (global vs each project). Offline mode shows only the current project.

## What it reads (OpenCode V2 rules)

**Config layers**, lowest → highest precedence:

1. system directory (`/etc/opencode`, `/Library/Application Support/opencode`, …)
2. global `~/.config/opencode/opencode.json(c)` (or `$XDG_CONFIG_HOME/opencode`)
3. project `opencode.json(c)` walked from the filesystem root down to the project
4. project `.opencode/opencode.json(c)` walked the same way

Every `.opencode` config overrides every direct config, and both override global.
If `opencode.json` and `opencode.jsonc` exist in the same directory, `.jsonc` is treated
as higher precedence. JSONC comments and trailing commas are supported. From managed
preferences, only policies in the macOS plist are read (see [Policies](#policies)).

**MCP servers**: V2 `mcp.servers.<name>`; V1-style `mcp.<name>` entries are still
recognized and flagged with a warning. A higher-precedence definition replaces the whole
server object (nothing is deep-merged).

**Skills**, registered lowest → highest precedence:

1. built-in (only visible via the runtime, not scanned on disk)
2. `.claude/skills` — global, then project ancestors from root to project
3. `.agents/skills` — global, then project ancestors from root to project
4. `~/.config/opencode/skills`
5. project `.opencode/skills` — ancestors from root to project
6. `skills` entries in config files (in layer/array order; relative paths resolve from
   the active working directory, `~/` from home; HTTP catalogs are reported but not
   fetched)

Within a source root: root-level `*.md` files are flat skills, a directory containing
`SKILL.md` is one skill and is not searched further, hidden entries and `node_modules`
are skipped, and the walk stops six directories below the source root.

Frontmatter read: `name`, `description`, `disable-model-invocation`, and
`metadata.opencode/autoinvoke` (which wins over `disable-model-invocation`). Permission
rules (`action: "skill"`, wildcard `resource`, `allow|ask|deny`) are evaluated
last-match-wins across config layers.

**Live status**: `GET /api/mcp` and `GET /api/skill` on the running OpenCode service,
using the URL from `opencode service status` and the password from
`<config>/service.json` (basic auth, user `opencode`), scoped to the project directory.
If the service is unreachable everything degrades gracefully to "unavailable".

## JSON output

`loadout list --json [all|mcp|skills|agents|plugins|commands|projects]`:

```jsonc
{
  "project": "/abs/path",
  "generatedAt": "2026-...",
  "config": { "layers": [{ "path", "scope", "kind", "order", "error?" }] },
  "runtime": { "available", "reason?", "url?", "location?", "servers": [...], "skillCount": 109 },
  "mcp": [
    {
      "name": "rea", "type": "local", "disabled": false,
      "command": ["/usr/local/bin/node", ".../rea", "mcp"],
      "environment": [{ "key": "REA_API_KEY", "display": "{env:REA_API_KEY}", "refs": ["REA_API_KEY"],
                        "unsetRefs": [], "literal": false, "looksSensitive": false }],
      "headers": [], "oauth": { "enabled": true, "entries": [] },
      "source": { "path": "...", "scope": "global", "kind": "global" },
      "overridden": [], "legacyFormat": false,
      "runtimeStatus": { "status": "connected" }
    }
  ],
  "skills": [
    {
      "id": "code-review", "name": "code-review", "description": "…",
      "path": ".../SKILL.md", "sourceRoot": "...", "scope": "project", "origin": "opencode",
      "format": "dir", "autoinvoke": true, "hiddenFromModel": false,
      "permission": { "effect": "allow" }, "shadowed": []
    }
  ]
}
```

`loadout list --json [all|mcp|skills|agents|plugins|commands|projects]` returns `config`,
`runtime` and the requested sections (`mcp`, `skills`, `agents`, `plugins`, `commands`;
`projects` adds `projects`, `global` and `duplicates`).
`loadout doctor --json` returns
`{ project, generatedAt, config, runtime, diagnostics, summary }` where each diagnostic is
`{ level: "error"|"warn"|"info", code, message, entity?, path? }`.

## Diagnostic codes

| Code | Level | Meaning |
| --- | --- | --- |
| `config.parse` | error | Config file is not valid JSONC |
| `mcp.invalid` | error | `mcp` / `mcp.servers` / a server entry has the wrong shape |
| `mcp.type.invalid` | error | Missing or unsupported `type` |
| `mcp.command.missing` / `mcp.command.invalid` | error | Local server needs a non-empty command array |
| `mcp.url.invalid` | error | Remote server needs an absolute `http(s)` URL |
| `mcp.timeout.invalid` | warn | Timeout is not a positive integer (or unknown timeout key) |
| `mcp.protocol.invalid` | warn | Protocol is not `auto`, `legacy` or `2026-07-28` |
| `mcp.legacy-v1` | warn | Server defined as `mcp.<name>` instead of `mcp.servers.<name>` |
| `mcp.overridden` | info | Lower-precedence definition was replaced (whole object) |
| `mcp.disabled` | info | Server is disabled |
| `mcp.env.unset` | warn | `{env:NAME}` reference where `NAME` is unset in this environment |
| `mcp.secret.literal` | warn | Credential-looking key has a literal (non `{env:...}`) value |
| `mcp.url.secret` | warn | URL contains a literal credential (masked in output) |
| `mcp.command.secret` | warn | Command contains a literal credential flag/value (masked in output) |
| `mcp.policy.denied` | warn | MCP server blocked by an `mcp.use` policy |
| `mcp.runtime.failed` | error | Running service reports the server failed to connect |
| `mcp.auth.needed` | warn | Server needs OAuth sign-in (`/mcps` or `opencode mcp auth <name>`) |
| `mcp.runtime.pending` | info | Server is still connecting |
| `mcp.runtime.missing` | warn | Configured (and enabled) but not reported by the running service |
| `mcp.runtime.disabled` | info | Runtime reports it disabled/disconnected while config does not |
| `skill.frontmatter.invalid` | warn | Unterminated or malformed frontmatter |
| `skill.description.missing` | warn | Skill will not be advertised to the model |
| `skill.id.nonportable` | info | ID does not follow lowercase-kebab-case |
| `skill.shadowed` | info | Same ID defined in several sources (winner + shadowed list) |
| `skill.permission.denied` | warn | Hidden and cannot be loaded (last matching denial rule) |
| `skill.policy.denied` | warn | Skill blocked by a `skill.use` policy |
| `policy.invalid` | warn | Malformed policy statement (dropped like OpenCode does) |
| `skill.permission.ask` | info | Will ask for approval before loading |
| `skill.autoinvoke.off` | info | Hidden from the model's available list, still loadable by ID |
| `skill.config.invalid` | warn | `skills` is not an array of strings |
| `skill.source.missing` | warn | `skills` config entry points to a path that does not exist |
| `skill.catalog.skipped` | info | HTTP skills catalog was not fetched (offline prototype) |
| `skill.runtime.missing` | warn | Found on disk but not reported by the running service |
| `skill.runtime.extra` | warn | Reported by the running service from disk, but not found by the scan |
| `skill.runtime.additional` | info | Runtime reports extra skills (built-in/catalog/MCP) |
| `runtime.location.mismatch` | warn | Service answered for another directory; live checks skipped |
| `agent.unreadable` | warn | Agent markdown file could not be read |
| `agent.config.invalid` | warn | Invalid entry in config `agents` |
| `plugin.failed` | error | Runtime plugin failed to load |
| `plugin.config.invalid` | warn | Invalid config `plugins` entry |
| `plugin.config.unloaded` | warn | Config-declared plugin not reported by the running service |
| `plugin.local.unloaded` | warn | Local `plugin/`/`plugins/` entry not reported by the running service |
| `command.unreadable` | warn | Command markdown file could not be read |
| `command.frontmatter.invalid` | warn | Command markdown frontmatter is malformed |
| `command.config.invalid` | warn | Invalid config `commands` entry |
| `command.shadowed` | info | Same command name defined in several places |
| `command.runtime.missing` | warn | Disk/config command not reported by the running service |
| `agent.frontmatter.invalid` | warn | Unterminated or malformed agent frontmatter |
| `agent.description.missing` | warn | Agent has no description |
| `agent.mode.invalid` | warn | Mode is not `primary`, `subagent` or `all` |
| `agent.shadowed` | info | Same agent ID defined in several sources (winner + shadowed list) |
| `agent.hidden` | info | Agent hidden from listings (`hidden: true`) |
| `agent.disabled` | info | Agent disabled (`disabled: true`) |

## Development

```sh
bun install          # runtime dep: jsonc-parser; dev: typescript, @types/bun, TUI type packages
bun test             # 199 tests across core, CLI, edits, backups, tools, policies, agents, plugins/commands/projects, actions, redaction, TUI
bun run typecheck    # tsc --noEmit (includes the TSX TUI page)
```

Layout:

```text
src/
  core/
    ...             (inventory, doctor, runtime, report)
    diff.ts         line-based diff previews
    frontmatter-edit.ts  in-place SKILL.md frontmatter updates
    fs-util.ts      atomic writes, symlink-safe targets, backup timestamps
    backups.ts      backup manifest, list/restore/undo (files + skill dirs)
    edit.ts         safe MCP/skill edits, validation, backups, atomic writes
    tools.ts        per-MCP-tool permission + policy evaluation
    policy.ts       mcp.use / skill.use policy evaluation + precedence
    redact.ts       URL/command/diff secret redaction
    agents.ts       markdown + JSON config agent discovery/merge + diagnostics
    plugins.ts      runtime/config/local plugin inventory + diagnostics
    commands.ts     markdown/config/runtime command inventory + diagnostics
    projects.ts     cross-project overrides/additions/duplicates comparison
  cli/
    index.ts        argument parsing (list/doctor/tools/backups/mcp/skill + plugins/commands/projects), JSON shapes, exit codes
    render.ts       human output (columns, colors, wrapping)
  tui/
    index.tsx       plugin entry: route "loadout", /loadout slash + palette command
    app.tsx         Solid/OpenTUI page (state, keymap layer, edit flows, layout)
    view.ts         pure presentation model (badges, rows, detail lines, layout math)
    shell.ts        shell quoting/splitting for command editing
  rpc.ts            shared RPC definition (mcpTools)
  server.ts         server plugin part: exposes MCP tool catalog over RPC
tests/              bun:test suites over temp sandboxes (incl. tui-view.test.ts)
```

The TUI plugin imports only `@opencode/plugin/tui`, `solid-js`, `@opentui/solid`,
`@opentui/core` (all provided by the host at runtime), `jsonc-parser` and relative project
files. Dev dependencies pin `@opencode/plugin@2.4.4` to match the installed OpenCode
version; bump them when upgrading OpenCode.

The core is deliberately pure (filesystem + optional runtime snapshot passed in), has
only the tiny `jsonc-parser` dependency for comment-preserving edits, and produces one
plain-JSON `Report` — that is the seam the CLI, the TUI, and a future Rust port all reuse.

## Porting to Rust later

The prototype is TypeScript because the OpenCode TUI plugin API is TypeScript/JSX, so
the same repo can host the core, the CLI, and the future `/loadout` TUI plugin without a
second toolchain. The core is intentionally portable:

- one tiny runtime dependency (`jsonc-parser` for JSONC edits); one `Report` JSON shape is
  the interface between core and UI
- pure functions taking a resolved `{ projectDir, homeDir, configDir, systemConfigDir, env }`
- all rules (paths, precedence, masking, diagnostic codes) are documented above and
  covered by tests, so a Rust rewrite can be validated against the `--json` output
- when/if a standalone Rust binary is worth it, keep the TS plugin/CLI as the integration
  layer or replace only the CLI binary and keep the JSON contract

## Security notes

- `{env:NAME}` references are shown as written; literal values in `environment`,
  `headers` and `oauth` are replaced with `***` in both human and JSON output.
- URLs with credential-looking query parameters/userinfo, command arguments after
  sensitive flags, and secrets in diff context lines are masked before printing or
  serializing. The interactive edit prompt still pre-fills the raw existing value so you
  can change it; that text only appears on your terminal.
- Runtime credentials (`service.json` password) stay in memory and are sent only to the
  service URL reported by `opencode service status` (not yet restricted to loopback).
- `mcp.secret.literal` is a heuristic based on the key name; it is a warning, not proof.
- Edits are validated before writing, written atomically, and backed up first. Backup
  files contain the original config (including any literal secrets) and stay on the local
  filesystem with the same permissions — delete them when no longer needed.
- JSONC edits preserve comments and unrelated keys, but editing/removing a property may
  reformat that object and drop a comment directly attached to a removed property
  (`jsonc-parser` behavior).

## Roadmap

1. **Done — step 1**: read-only core + CLI (`list`, `doctor`, `--json`, live status).
2. **Done — step 2**: OpenCode TUI plugin (`src/tui`): `/loadout` slash command + palette
   entry, full-screen route with MCP / Skills / Doctor tabs, master/detail panes, live
   TUI-store status, filtering, refresh, keyboard + mouse navigation, responsive layout.
3. **Done — step 3**: safe edits in core/CLI/TUI — enable/disable toggles, add/edit/remove
   MCP servers and skills, validation, confirm + diff previews (`--dry-run`), backups,
   atomic comment-preserving JSONC edits, MCP templates, skill add wizard, touchpad/mouse
   wheel scrolling for lists and details; plus MCP tool catalogs (TUI + `loadout tools`),
   `mcp.use`/`skill.use` policy awareness, symlink-safe writes, secret redaction in
   reports/diffs, project-local write targeting, quoted command editing; agents tab with
   markdown content, SKILL.md content in details, inline live search on all tabs, and
   bulleted tool lists; JSX diff-preview confirm dialog before every save, backup manifest
   with `loadout backups list|restore|undo` + TUI undo; tool filtering (`f`), description
   collapse (`c`), per-tool permission/policy status, tool counts in MCP rows; runtime
   connect/disconnect/retry actions in the actions menu; clearer server-plugin restart
   hint for `loadout tools`; JSON-defined agents; Plugins/Commands tabs; cross-project
   Projects view; MCP detail header total tool count.
4. **Step 4 — loadouts**: named sets of MCP servers + skills, apply per project, diff
   project vs global, export/import/share.
5. **Later**: HTTP catalog fetch, context-cost estimates, managed-config awareness,
   agent add/edit.

## Known limitations (steps 1–3)

- Markdown bodies and agent prompts are edited in `$VISUAL`/`$EDITOR` (or the read-only
  viewer if no editor exists); the in-app field editors cover skill frontmatter and
  agent description/mode/model/hidden/disabled. Config command fields are editable in-app;
  markdown command frontmatter is edited in the editor. Built-in/runtime commands are
  read-only (no template on disk).
- JSON-defined agents merge config fields over markdown agents by ID; config `disabled:
  true` is shown as a disabled agent rather than removed from the inventory.
- Cross-project comparison uses the projects reported by the running OpenCode service
  (`/api/project`); offline it shows only the current project. Only definitions whose
  files live inside a project directory count as that project's own overrides/additions.
- “Only projects with overrides” filters to projects with at least one override entry
  (project additions/duplicates alone do not match). Jumping projects switches the
  current Loadout page and keeps previously visited projects pinned in the Projects
  list (current first, then recently visited); there is no separate persisted
  per-project route yet.
- Plugin check/update only applies to package-source plugins (built-in/local plugins
  have no update channel). Reloading plugins rebuilds every loaded location, which
  cancels pending permissions/forms; running sessions continue at the next step.
- Detail markdown content is capped at 600 lines in the panel (with a truncation note). MCP advanced fields (cwd, timeout, protocol,
  pool, codemode, oauth) are preserved on edit but only editable via config files/CLI
  JSON edits; TUI wizards set type, name, command/URL and disabled state.
- Undo restores file backups only; adding a brand-new skill/config file (no prior file to
  back up) has no automatic undo entry. Restoring a directory skill replaces the whole
  directory.
- MCP tools require the plugin's server part and a reachable service; `loadout tools`
  fails offline or until the server plugin is loaded (the error suggests
  `opencode service restart`). Tools appear only after the server connects and registers
  them.
- Per-tool permission evaluation matches the tool side of `tool.use` rules; per-input
  conditions and per-agent tool permission overrides are not modeled.
- Policies are read from config files and the macOS managed-preferences plist; Console
  workspace policies (delivered over the network) are not read statically.
- OAuth sign-in still hands off to `/mcps` / `opencode mcp auth <name>`; the TUI does not
  run the interactive auth flow.
- HTTP skill catalogs are listed but not fetched; their skills are not shown.
- MCP skills (`<server>:<skill>`) appear only in the runtime cross-check, not as disk skills.
- Frontmatter parser supports a YAML subset (scalars, quotes, nested maps, `|`/`>` block
  scalars); anchors, multi-document files and flow collections are not interpreted.
- Permission matching covers top-level `permissions` rules with `*` wildcards; per-agent
  `agents.<id>.permissions` and MCP skill version hashes (`@sha256:...`) are not modeled
  (agent config permissions are displayed, not evaluated).
- Plugin entries include OpenCode's built-in plugins alongside user plugins; use the
  Plugins tab filter to narrow them.
- Managed settings beyond policies (Windows registry policies, plist settings other than
  policies) are not read.
