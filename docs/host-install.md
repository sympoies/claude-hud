# Installing this fork on a host

The maintainer's hosts run this fork directly from a source checkout, not
from the published `claude-hud` plugin package. The plugin only provides the
`/hud` skill; the statusline itself renders from the
checkout (see "Host statusline wiring" in [AGENTS.md](../AGENTS.md)). A host
needs all four steps below. Skipping step 4 still renders a HUD, but it falls
back to the default display: used instead of remaining usage, and the
cost, duration, speed and effort lines missing. That failure is easy to miss.

## 1. Install Node and bun

Upstream runs the HUD logic in a caged Node 22.18+ process even when bun
launches it, which costs about three times the CPU of the old single process
on every refresh. The command in step 3 therefore sets `CLAUDE_HUD_IN_PROCESS=1`,
which makes bun render in its own process (see "Fork-only in-process render"
in [AGENTS.md](../AGENTS.md)). `node` is still needed on the host's `PATH` for
the `/hud` skill's subcommands, which always run caged.

- macOS: `brew install bun` (homebrew-core).
- Linux: the distribution's bun or the Homebrew-on-Linux formula, so that
  the binary has a stable absolute path such as
  `/home/linuxbrew/.linuxbrew/bin/bun`.

## 2. Check out the fork

```sh
git clone https://github.com/sympoies/claude-hud.git "$HOME/Project/sympoies/claude-hud"
```

Keep the checkout on `main`; updating the HUD is just a fast-forward of it.
Nothing needs to be installed or built to run it. `npm ci` is only for
development (`npm run typecheck`).

## 3. Point `statusLine` at the checkout

In `~/.claude/settings.json`, and in every per-account settings file if
`CLAUDE_CONFIG_DIR` is used and those files are not symlinks to it, set:

```json
{
  "statusLine": {
    "type": "command",
    "command": "bash -c 'cols=$(stty size </dev/tty 2>/dev/null | awk '\"'\"'{print $2}'\"'\"'); export COLUMNS=$(( ${cols:-120} > 4 ? ${cols:-120} - 4 : 1 )); exec env CLAUDE_HUD_IN_PROCESS=1 \"<BUN>\" --env-file /dev/null \"$HOME/Project/sympoies/claude-hud/src/index.ts\"'"
  }
}
```

Replace `<BUN>` with the absolute bun path from step 1, for example
`/opt/homebrew/bin/bun`. The `stty` wrapper passes the real terminal width,
which Claude Code does not export to statusline commands.

Do not run `hud install` afterwards; it rewrites this command to the
plugin cache and detaches the checkout.

## 4. Install the display configuration

```sh
mkdir -p ~/.claude/plugins/claude-hud
cp docs/host-config.json ~/.claude/plugins/claude-hud/config.json
```

The HUD reads this file from the active Claude config directory, so an
account that runs with `CLAUDE_CONFIG_DIR` reads
`$CLAUDE_CONFIG_DIR/plugins/claude-hud/config.json`. Either copy the file
there too, or make each account's `plugins` a symlink to `~/.claude/plugins`
so that every account shares one copy.

[`host-config.json`](host-config.json) is the maintainer's standard
configuration: two path levels, git ahead/behind warnings, the cost, duration,
speed and effort lines on, the tool, agent, todo, config-count, session-token
and prompt-cache lines off, and `"usageValue": "remaining"` (usage shown as what
is left, in the battery style). Hosts must use the same file; change it here first,
then copy it to each host.

## Verify

```sh
echo '{"model":{"display_name":"Opus"},"workspace":{"current_dir":"'"$PWD"'"}}' \
  | CLAUDE_HUD_IN_PROCESS=1 bun --env-file /dev/null src/index.ts
```

This prints the model and a context bar. In a live session, the usage bar
should read as remaining (close to 100% right after a reset).

For the matching native Codex footer and the renderer/mod design, see
[remaining-capacity status](cross-harness-status.md).
