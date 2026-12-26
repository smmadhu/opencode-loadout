# opencode-loadout

One place to see and manage everything your OpenCode is carrying: MCP servers, skills,
agents, plugins and commands.

I made this because OpenCode setup gets messy fast. One MCP server is in global config,
another in the project, skills come from three or four folders, and when something is not
working you end up opening files one by one. With this you type `/loadout` and see all of
it: what is loaded, which file it came from, and what is broken. You can fix most of it
from the same screen.

![opencode-loadout demo](docs/demo.gif)

It comes in two parts, both using the same code underneath:

- **`/loadout` page** inside the OpenCode TUI
- **`loadout` command** for the terminal, scripts and CI

> Still a prototype (v0.1.0). It works and has tests, but it is not on npm yet, so you
> install it directly from GitHub. Built and tested against OpenCode 2.4.4.

## Contents

- [What you get](#what-you-get)
- [Install](#install)
- [Using the /loadout page](#using-the-loadout-page)
- [Using the CLI](#using-the-cli)
- [How edits stay safe](#how-edits-stay-safe)
- [Backups and undo](#backups-and-undo)
- [Secrets](#secrets)
- [Which config wins](#which-config-wins)
- [What doctor checks](#what-doctor-checks)
- [What it cannot do yet](#what-it-cannot-do-yet)
- [What's next](#whats-next)
- [Development](#development)

## What you get

**See everything in one place**

- **MCP servers**: local or remote, command or URL, live status (connected, failed, needs
  auth, pending, disabled), and which config file each one came from.
- **MCP tools**: every tool a connected server gives you, with its description and whether
  it is `allow`, `ask` or `deny`.
- **Skills**: from `.opencode`, `.claude`, `.agents` and your config, with the full
  `SKILL.md` content.
- **Agents**: both markdown and JSON ones, with mode, model, permissions and prompt.
- **Plugins**: active, failed, or in your config but not loaded.
- **Commands**: markdown, config and built-in slash commands.
- **Projects**: which projects override your global setup, what they add, and what is
  defined twice.

**Know why something is not working**

- `doctor` finds broken config, unset env variables, failed servers, skills with no
  description, duplicates, and more.
- If the same name is in two places, it shows which one wins and which ones are hidden.
- If a policy is blocking a server or skill, it says so and shows the rule.

**Fix it without opening files**

- Add, edit, remove, enable and disable, with a diff before anything is saved.
- Connect, disconnect and retry MCP servers from the page.
- Automatic backups, and undo with one key.
- Comments in your `opencode.jsonc` stay, and symlinked dotfiles stay symlinked.

## Install

You need OpenCode `>= 2.4.4`. [Bun](https://bun.sh) is required for the source install
and for the `loadout` CLI; the plugin itself runs inside OpenCode's own runtime. There is
no build step.

### Install the `/loadout` plugin from Git

**Option A — let OpenCode install the Git package (recommended):**

```sh
opencode plugin add github:smmadhu/opencode-loadout
opencode service restart
```

To pin a release tag:

```sh
opencode plugin add github:smmadhu/opencode-loadout#v0.1.0
opencode service restart
```

Then close and reopen OpenCode and run `/loadout`. `opencode plugin add` registers the
plugin for you, so no symlink is needed.

**Option B — clone and link (if `plugin add` rejects the Git spec on your version):**

```sh
git clone https://github.com/smmadhu/opencode-loadout
cd opencode-loadout
bun install
mkdir -p ~/.config/opencode/plugins
ln -s "$(pwd)" ~/.config/opencode/plugins/opencode-loadout
opencode service restart
```

For a single project instead of every project, link into
`<project>/.opencode/plugins/opencode-loadout`. Use **one** install method at a time;
having both a global and project-local copy causes `Duplicate plugin ID` errors.

You need the `opencode service restart` (and a TUI reopen) only after installing or
updating the plugin. Normal config and skill changes are picked up live.

### Install the `loadout` CLI

From the cloned repo:

```sh
bun install
bun link
loadout --help
```

If you do not want to link it globally, run `bun run loadout` from the repo, or
`bun run /path/to/opencode-loadout/src/cli/index.ts`.

### Update / remove

For `opencode plugin add` installs, remove the exact specifier you added, then add the
new version (use the pinned tag string if you installed with one):

```sh
opencode plugin remove github:smmadhu/opencode-loadout
opencode plugin add github:smmadhu/opencode-loadout#v0.2.0
opencode service restart
```

`opencode plugin list` shows what OpenCode currently has loaded. For clone + link
installs:

```sh
cd opencode-loadout
git pull
bun install
opencode service restart
```

## Using the `/loadout` page

Open OpenCode, type `/loadout` and press Enter. The list is on one side and details of the
selected item on the other. On a small terminal they stack.

There are seven tabs:

| Key | Tab | What you can do there (press `enter` on an item) |
| --- | --- | --- |
| `1` | MCP | Connect, disconnect, retry, enable/disable, edit URL or command, filter tools, remove |
| `2` | Skills | Show/hide from model, edit description, open in editor, view, remove |
| `3` | Agents | Edit description, mode and model, hide, disable, open in editor, view, remove |
| `4` | Plugins | Check for update, update, enable in or remove from config, reload plugins |
| `5` | Commands | Open in editor, view, copy the slash name, edit config command fields, remove |
| `6` | Projects | Jump to that project's loadout, open its config, show only projects with overrides |
| `7` | Doctor | Read each problem in full, with the file path |

### Keys

| Key | What it does |
| --- | --- |
| `1`–`7`, `←`/`→`, `tab`/`shift+tab` | Switch tabs |
| `↑`/`↓` or `k`/`j` | Move in the list |
| `PgUp`/`PgDn` or `ctrl+u`/`ctrl+d` | Move by a page |
| `home` / `end` | First / last item |
| `enter` | Actions for the selected item |
| `a` | Add an MCP server, skill, agent or command (depends on the tab) |
| `t` | Quick toggle: MCP on/off, or show/hide a skill from the model |
| `u` | Undo the last change |
| `/` | Search the current tab, filters as you type |
| `f` | Filter MCP tools |
| `c` | Show/hide MCP tool descriptions |
| `o` | Projects tab: only projects with overrides |
| `x` | Clear the filter |
| `[` / `]` | Scroll the details |
| `r` | Refresh |
| `esc` | Go back |

Mouse works too: click a row or tab, and scroll over the list or details.

### Good to know

- **Disconnect and disable are different.** Disconnect only stops the running server and
  leaves your config alone. Disable writes `disabled: true` in the config file.
- **Hiding a skill does not delete it.** The model stops seeing it in its list, but it can
  still be loaded by ID.
- **Toggles change the original file.** If a server is defined globally, switching it off
  here switches it off for every project.
- **Adding an MCP server** has ready options for Context7 and Sentry, or give your own URL
  or command.
- **Open in editor** uses `$VISUAL`, then `$EDITOR`, then whichever of `nano`, `vim`,
  `nvim` or `vi` it finds. With no editor, you get a read-only viewer. Files opened this
  way are saved by your editor directly, so there is no diff or backup. Config command
  templates are the exception, those still show a diff first.
- **Sign-in** (OAuth) is not done here. Use `/mcps` or `opencode mcp auth <name>`.

## Using the CLI

### Look around

```sh
loadout                       # everything for the current project
loadout list mcp              # or: skills, agents, plugins, commands, projects
loadout plugins               # short form, also works for commands and projects
loadout doctor                # what is wrong
loadout doctor --all          # also show the small info messages
loadout tools                 # tools from all connected MCP servers
loadout tools context7        # tools from one server
```

It looks like this:

```text
$ loadout list mcp --offline
OpenCode loadout · ~/work/app
  config:
    global           ~/.config/opencode/opencode.json
    project/.opencode ./.opencode/opencode.json
  runtime: skipped (--offline)

MCP servers (2)
  context7  remote global  · unknown
      url https://mcp.context7.com/mcp
  files     local  project · unknown
      $ npx -y some-files-mcp --token ***

diagnostics: 0 errors · 1 warning · 0 info — run `loadout doctor`
```

Status is `unknown` here only because of `--offline`. The `***` is a secret it has hidden.

### MCP servers

```sh
# remote server, saved globally
loadout mcp add context7 --global --url https://mcp.context7.com/mcp

# local server, saved in this project (the command goes after --)
loadout mcp add everything -- npx -y @modelcontextprotocol/server-everything

# with env variables
loadout mcp add mine --env LOG_LEVEL=debug --env API_KEY='{env:MY_KEY}' -- node server.js

loadout mcp edit context7 --header CONTEXT7_API_KEY='{env:CONTEXT7_API_KEY}'
loadout mcp disable context7 --dry-run    # only show what will change
loadout mcp disable context7
loadout mcp enable context7
loadout mcp remove context7
```

`mcp add` stops if the name already exists. Use `mcp edit`, or `--force` to replace it.

### Skills

```sh
loadout skill add release-notes --description "Prepare release notes"
loadout skill edit release-notes --description "Prepare release notes and changelog"
loadout skill edit release-notes --disable    # hide from the model
loadout skill edit release-notes --enable
loadout skill remove release-notes
```

`skill add` also takes `--name`, `--body` and `--global`. Agents, plugins and commands can
be listed from the CLI, but to edit them use the `/loadout` page.

### Options

| Option | What it does |
| --- | --- |
| `--project <dir>` | Work on another project folder |
| `--global` | For `list`/`doctor`: only system and global config. For `mcp` and `skill add`: use the global one |
| `--dry-run` | Show the change, write nothing |
| `--json` | JSON output, for scripts |
| `--offline` | Don't talk to the running OpenCode service |
| `--strict` | `doctor`: fail on warnings also |
| `--all` | `doctor`: show info messages also |
| `--no-color` | Plain text |
| `-h`, `-v` | Help, version |

### In CI

```sh
loadout doctor --strict --offline
```

| Exit code | Meaning |
| --- | --- |
| `0` | All good |
| `1` | `doctor` found errors (or warnings with `--strict`), or the command failed |
| `2` | Wrong command or option |

## How edits stay safe

Every change made through loadout goes like this:

1. The new value is checked first. A wrong URL or empty command is not saved.
2. On the page you see the diff and confirm. On the CLI the change is saved straight away
   and the diff is printed, so use `--dry-run` if you want to look first.
3. The old file is backed up.
4. The new file is written in one go, so you never get a half-written config.

Also:

- Only the part you changed is touched. Comments and other settings stay. If you remove
  something, a comment attached to it can go with it.
- If your config is a symlink to a dotfiles repo, the real file is updated and the link
  stays.
- "Project" means this project only. It never writes new entries to a parent folder's
  config.
- If removing something brings back another definition with the same name, it warns you.

## Backups and undo

```sh
loadout backups                     # list, newest first
loadout backups undo --dry-run      # see what undo will do
loadout backups undo                # restore the newest one
loadout backups restore <id>        # restore a specific one
```

Or press `u` on the page.

- Undo takes its own backup first. So running undo twice brings your change back, it does
  not go two steps back. To go further back, use `restore <id>`.
- If loadout created a brand new file, there is nothing older to restore. Use `remove`.
- Config backups are saved **next to the config file** as
  `opencode.json.loadout-bak.<time>`. Everything else goes in
  `~/.config/opencode/loadout-backups/`.

Backups are full copies, including any secret written in the file. For project configs, add
this to your `.gitignore` so you don't commit them by mistake:

```gitignore
*.loadout-bak.*
```

## Secrets

Please don't write keys directly in config. Write `{env:MY_KEY}` and keep the real value in
your environment. `doctor` warns when it sees a key written directly.

If one is there anyway, loadout tries to show `***` in place of it: in env, headers, OAuth
settings, URLs like `?api_key=...`, command flags like `--token ...`, and in diffs and JSON
output.

Some honest limits:

- It guesses from names like `token`, `key`, `secret` and `password`. A secret under an
  unusual name can still show up, so check once before pasting output somewhere public.
- When you edit a URL or command on the page, the real value is shown in the input box.
- The viewer and details show skill, agent and command files as they are.

There is no tracking or analytics. The only service loadout itself calls is your OpenCode
service, at the address `opencode service status` gives, using the password from OpenCode's
`service.json`.

## Which config wins

Lowest to highest, the later one wins:

1. System config
2. Global: `~/.config/opencode/opencode.json(c)`
3. `opencode.json(c)` in parent folders, then the project
4. `.opencode/opencode.json(c)` in parent folders, then the project

If both `.json` and `.jsonc` are in the same folder, `.jsonc` wins.

**The thing that catches people:** for MCP servers the winner replaces the *whole* server,
nothing is merged. If your project redefines a global server and you leave out the headers,
the headers are gone.

For skills, lowest to highest: system, `.claude/skills`, `.agents/skills`, global OpenCode
skills, project `.opencode/skills`, then paths in the `skills` list of your config.

**Policies are the opposite**: system beats global, and global beats project. So a project
cannot unblock what your company config has blocked.

## What doctor checks

| Area | It tells you about |
| --- | --- |
| Config | Files that are not valid JSON/JSONC |
| MCP setup | Wrong or missing type, command, URL, timeout or protocol; old V1 format |
| MCP secrets | Keys written directly in env, headers, URL or command; `{env:NAME}` that is not set |
| MCP live | Failed to connect, needs sign-in, still connecting, not loaded by OpenCode |
| Skills | No description, broken frontmatter, unusual ID, missing source folder, hidden or denied |
| Agents | No description, wrong mode, broken frontmatter, hidden or disabled |
| Plugins | Failed to load, or configured but not loaded |
| Commands | Broken frontmatter or config, not loaded by OpenCode |
| Duplicates | Same name in more than one place, and which one wins |
| Policies | Servers and skills blocked by policy, and wrongly written rules |

Every message has a code like `mcp.env.unset`. The full list is in
[docs/REFERENCE.md](docs/REFERENCE.md#diagnostic-codes).

## What it cannot do yet

- No OAuth sign-in from the page.
- No switching a global server off for just one project.
- Skills from HTTP catalogs are listed as a source but not downloaded.
- MCP options like `timeout`, `cwd`, `protocol` and `oauth` are kept when you edit, but to
  change them you have to open the config file.
- MCP tools need the plugin loaded and OpenCode running. If `loadout tools` fails, try
  `opencode service restart`.
- Offline, the Projects view shows only the current project.
- Permissions set per agent are shown, but not used when working out tool access.

More small ones are in
[docs/REFERENCE.md](docs/REFERENCE.md#known-limitations-steps-13).

## What's next

- **Named loadouts**: save a set of servers and skills, like `frontend` or `work`, and
  switch between them. This is the main one, and where the name comes from.
- Share a loadout with your team.
- Show how much context each server and skill is using.
- Fetch skills from HTTP catalogs.

## Development

```sh
bun install
bun test             # tests use temp folders, not your real config
bun run typecheck
```

```text
src/
  core/       all the real logic: read config, find skills, doctor, edits, backups
  cli/        the loadout command
  tui/        the /loadout page
  server.ts   small server plugin that gives the MCP tool list
  rpc.ts      contract between the server part and the page
tests/
```

The CLI and the page both use `src/core`, so fix something there and both get it. This repo
also links itself in `.opencode/plugins/`, so opening OpenCode here loads your working copy.

JSON output format, exact rules and internals are in
[docs/REFERENCE.md](docs/REFERENCE.md).
