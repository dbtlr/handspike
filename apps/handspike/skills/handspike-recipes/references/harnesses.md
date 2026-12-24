# Agent harnesses: settings, MCP servers and plugins

Read this when a fleet shares settings, MCP servers or plugins between the agent harnesses its people use, such as Claude Code, Codex, OpenCode, Grok and Antigravity.

A harness writes to its own settings file, and so do its users. So declare single [keys](keys.md) there and never the whole file. A Claude Code plugin is the exception: only the harness can install one, so a small script step runs its command.

## Install the harnesses and set keys

`layers/base/packages.yaml`:
```yaml
items:
  - {manager: mise, name: codex, version: latest}
  - {manager: mise, name: opencode, version: latest}
  - {manager: mise, name: grok, version: latest}
  - {manager: mise, name: antigravity-cli, version: latest}
```

`layers/base/variables.yaml`:
```yaml
docs-server:
  url: https://example.com/mcp
```

`layers/base/keys.yaml`:
```yaml
claude-updates:
  path: ~/.claude/settings.json
  format: json
  key: [env, DISABLE_AUTOUPDATER]
  hold: enforce
  value: "1"
claude-deny:
  path: ~/.claude/settings.json
  format: json
  key: [permissions, deny]
  hold: contain
  value: ["Read(./.env)"]
codex-updates:
  path: ~/.codex/config.toml
  format: toml
  key: [check_for_update_on_startup]
  hold: enforce
  value: false
opencode-updates:
  path: ~/.config/opencode/opencode.json
  format: json
  key: [update]
  hold: enforce
  value: disable
grok-updates:
  path: ~/.grok/config.toml
  format: toml
  key: [cli, auto_update]
  hold: enforce
  value: false
claude-docs:
  path: ~/.claude.json
  format: json
  key: [mcpServers, docs]
  hold: enforce
  value: {type: http, url: "${docs-server.url}"}
codex-docs:
  path: ~/.codex/config.toml
  format: toml
  key: [mcp_servers, docs]
  hold: enforce
  value: {url: "${docs-server.url}"}
opencode-docs:
  path: ~/.config/opencode/opencode.json
  format: json
  key: [mcp, servers, docs]
  hold: enforce
  value: {type: remote, url: "${docs-server.url}"}
grok-docs:
  path: ~/.grok/config.toml
  format: toml
  key: [mcp_servers, docs]
  hold: enforce
  value: {url: "${docs-server.url}"}
antigravity-docs:
  path: ~/.gemini/config/mcp_config.json
  format: json
  key: [mcpServers, docs]
  hold: enforce
  value: {serverUrl: "${docs-server.url}"}
```

`layers/tag-work/keys.yaml`:
```yaml
claude-deny:
  value: ["Read(./secrets/**)"]
```

Claude Code is a package too. The recipe [below](#install-a-claude-code-plugin) declares it, so that a plugin can wait for it. Without plugins, add `{manager: mise, name: claude, version: latest}` to the items above instead.

Declare only the harnesses a Node uses, in a scope that reaches just those Nodes. A key creates a missing file, whether or not the harness is installed.

### Settings

- **One owner for updates.** The packages lane upgrades each harness at an apply, so the update keys turn off the harness's own updates. Add `autoUpdate: true` to an item for upgrades between applies. Antigravity has no key for it: set `AGY_CLI_DISABLE_AUTO_UPDATE=true` in a [shell startup file](shell-and-git.md). mise can hold a new release back for some days: see `minimumReleaseAge` in [packages](packages.md#declare-packages).
- **Lists that others add to.** Use `hold: contain` for permission rules and for hooks, such as `[hooks, PreToolUse]` in Claude Code. Scopes add entries, and an entry that a person or a tool adds stays.
- **Paths in values.** A value that starts with `~/` is written as an absolute path, which Codex needs.

### MCP servers

- **Declare the whole entry** under the server's name with `hold: enforce`. An outside edit to it is drift, and the servers beside it are not touched. When a person lets Codex remember its approval of one of the server's tools, Codex saves that inside the entry, and every apply to it fails until someone deletes the entry's `tools` tables.
- **Add one by hand** with the harness's own command, such as `codex mcp add`. In a `config.toml` that handspike created, a `[mcp_servers.<name>]` table typed in an editor makes the file invalid, and Codex then refuses to start.
- **Change** a server by editing its value. **Withdraw** it by deleting the declaration: the next operator apply takes the entry out if handspike added it and nobody changed it since. An entry that was there first stays. When Grok or Codex has rewritten the entry as a table of its own, that apply fails instead. Then take the entry out with the harness's command, such as `grok mcp remove docs`, and apply again.
- **Backups.** Before a change, the Agent saves the whole file under `~/.local/state/handspike/backups` on the Node. `~/.claude.json` also holds account details, so its copies do too.
- **Secrets.** handspike cannot deliver one yet. Leave a server that needs a token to the operator.
- **Comments.** handspike cannot manage a JSON file that holds comments. Where an account keeps `opencode.jsonc`, `opencode.json` can sit beside it. OpenCode prefers `opencode.jsonc` where both set a key, and handspike does not see that, so take the managed keys out of it first.

## Install a Claude Code plugin

Naming a plugin in `settings.json` does not install it. This recipe writes a small marketplace that pins the plugin to one commit, then installs from it. Each plugin gets a marketplace of its own, so any scope can add one. The Node needs Git, which Claude Code uses for the download.

`layers/base/recipes.yaml`:
```yaml
recipes:
  claude-code:
    packages:
      claude: {manager: mise, name: claude, version: latest}
    expose:
      program: {value: claude, requires: [claude]}
  pinned-marketplace:
    inputs: [plugin, repository, commit]
    files:
      "~/.local/share/fleet-plugins/${plugin}/.claude-plugin/marketplace.json":
        content: |
          {
            "name": "fleet-${plugin}",
            "owner": {"name": "fleet"},
            "plugins": [
              {
                "name": "${plugin}",
                "source": {"source": "url", "url": "${repository}", "sha": "${commit}"}
              }
            ]
          }
    expose:
      plugin:
        value: "${plugin}"
        requires: ["~/.local/share/fleet-plugins/${plugin}/.claude-plugin/marketplace.json"]
      commit: {value: "${commit}"}
  claude-plugin:
    inputs: [program, plugin, commit]
    steps:
      install:
        inputs: {PROGRAM: "${program}", PLUGIN: "${plugin}", COMMIT: "${commit}"}
        check: |
          id="$PLUGIN@fleet-$PLUGIN"
          test -f "$HOME/.claude/plugins/installed_plugins.json" || exit 1
          # Without white space, the layout of the file does not matter.
          all=$(tr -d '[:space:]' < "$HOME/.claude/plugins/installed_plugins.json") || exit 3
          case "$all" in *'"version":2,'*) ;; *) exit 3 ;; esac
          entry="${all#*\"$id\":[}"
          test "$entry" != "$all" || exit 1
          entry="${entry%%]*}"
          user="${entry#*\"scope\":\"user\"}"
          test "$user" != "$entry" || exit 1
          # The record outlives the copy when a download fails.
          test -d "$HOME/.claude/plugins/cache/fleet-$PLUGIN" || exit 2
          case "${user%%\"scope\":*}" in *"\"gitCommitSha\":\"$COMMIT\""*) ;; *) exit 2 ;; esac
          tr -d '[:space:]' < "$HOME/.claude/settings.json" | grep -Fq "\"$id\":true" || exit 2
        apply: |
          PATH="$HOME/.local/share/mise/shims:$PATH"
          id="$PLUGIN@fleet-$PLUGIN"
          copy="$HOME/.claude/plugins/cache/fleet-$PLUGIN"
          git --version >/dev/null || { echo 'Claude Code needs Git to download a plugin.' >&2; exit 3; }
          "$PROGRAM" plugin marketplace add "$HOME/.local/share/fleet-plugins/$PLUGIN" || exit 3
          # Claude Code keeps a copy whose version did not change, so the copy goes first.
          # An uninstall would also delete the options that a person saved for the plugin.
          if test -e "$copy"; then rm -r "$copy" || exit 3; fi
          "$PROGRAM" plugin install "$id" || exit 3
          # Some plugins are disabled until someone enables them.
          tr -d '[:space:]' < "$HOME/.claude/settings.json" | grep -Fq "\"$id\":true" ||
            "$PROGRAM" plugin enable --scope user "$id"
        down: |
          PATH="$HOME/.local/share/mise/shims:$PATH"
          "$PROGRAM" plugin uninstall "$PLUGIN@fleet-$PLUGIN" || exit 3
          "$PROGRAM" plugin marketplace remove "fleet-$PLUGIN"
use:
  claude: {recipe: claude-code}
  sample-marketplace:
    recipe: pinned-marketplace
    with:
      plugin: sample
      repository: https://example.com/org/sample.git
      commit: 0123456789abcdef0123456789abcdef01234567
  sample-plugin:
    recipe: claude-plugin
    with:
      program: {ref: claude.program}
      plugin: {ref: sample-marketplace.plugin}
      commit: {ref: sample-marketplace.commit}
```

- **Add a plugin** with two uses like the last two. `plugin` is the name in the plugin's own manifest, and `commit` is a full commit ID in lowercase. A plugin runs code as the account, so read a commit before you pin it.
- **Update** by changing `commit`. The step replaces the installed copy, also when the plugin's version number did not change, and keeps the options that a person saved for the plugin. If the download fails, the plugin does not load until an apply succeeds. Open sessions pick up the change when they restart.
- **What drifts.** A plugin that someone removes, disables or installs at another commit is drift, and so is one whose installed copy is gone. The check reads Claude Code's own record, `installed_plugins.json`. It fails, and says nothing about the plugin, when Claude Code changes that file's version.
- **Remove** in two applies. First set `state: absent` on the `sample-plugin` use. Once every Node has applied it, delete both uses, and declare the marketplace file `state: absent` in `files.yaml` to remove it too. The first apply also deletes the plugin's saved options. Where someone had already uninstalled the plugin, its marketplace stays registered: run `claude plugin marketplace remove fleet-sample` there.
- **An earlier installation** of the same plugin from another marketplace stays, and Claude Code then loads both. Uninstall it by hand.
- **Where Claude Code looks.** The keys and the step assume that `CLAUDE_CONFIG_DIR` is unset.
- **Other harnesses.** Codex can install from the same marketplace, but does not report which commit it installed, so no step here covers it.
