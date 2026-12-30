# Repository policy

## Scope

This repository is a maintained fork of `jarrodwatts/claude-hud`. Preserve an
easy-to-review relationship with upstream while carrying only deliberate fork
changes. [`CLAUDE.md`](CLAUDE.md) remains the upstream-shaped build and
architecture guide.

## Boundaries

- Keep the plugin public-safe. Never commit credentials, transcript contents,
  local Claude configuration, provider payloads, or generated user state.
- Prefer upstream-compatible source changes. Separate fork-only behavior and
  document why it cannot be configured or contributed upstream.
- Edit `src/`, tests, documentation, or metadata as owned by the change. There
  is no build: `dist/index.js` is a committed launcher stub that must stay as
  upstream ships it.
- Keep versions aligned across `package.json`, `package-lock.json` and both
  plugin manifests when a release changes the public version.

## Fork-only rendering

Upstream's `display.usageValue = "remaining"` only changes the number. The fork
carries these deliberate differences, all inside that existing option so no new
config key exists; percent mode is unchanged. Upstream has no equivalent and
treats the bar as a used-share gauge, so they cannot be reached by
configuration or offered upstream without changing its meaning.

- Battery bar: the usage bar is filled by capacity left and drains as quota is
  used, so number and bar point the same way. An unknown quota stays empty.
- Capacity palette: the number and bar take a fixed colour keyed on capacity
  left (cyan-green at 80% or more, then green, sand, orange, red, and gray when
  empty), matching the maintainer's companion capacity meter. It replaces the
  used-share colours, `colors.usage*` and the `display.usage*Threshold` colour
  bands (caution, warning, critical) in this mode only. The pace marker keeps
  its own colour.
- Exhaustion: the single-line limit notice is not used. An exhausted window
  stays visible as `0% left` with its warning and reset time, and the other
  window keeps its own number, so no remaining capacity is hidden. Percentages
  in this mode carry a ` left` suffix; the `Context N%` text is untouched, as
  consumers read it as used. See
  [docs/cross-harness-status.md](docs/cross-harness-status.md) for the
  matching native Codex preset.

## Fork-only in-process render

Upstream renders in two processes: `hud.mjs` starts the logic in a caged Node
child under the permission model, and under Bun it first relays the whole run
to Node. Measured on synthetic payloads that is about 0.3 s of CPU per
refresh against about 0.1 s for the previous single process, paid by every
Claude session on a host. With `CLAUDE_HUD_IN_PROCESS=1`, Bun renders in its
own process through the same logic (`respond` in `src/main.ts`) and the same
collector probes, at about 1.05x to 1.2x of the old cost. It applies only
under Bun; Node and the `/hud` subcommands keep the cage.

The boundary, stated exactly. In this mode logic keeps the host user's full
filesystem, network and child-process access, and has neither the 10 s wall nor
the 64 KiB output cap of the cage. The only thing cut is `process.env`: before
logic runs, `scrubEnv` removes every variable except the cage's list (home,
config directory, columns, locale, time zone, the cloud-provider switches), the
real `PATH` that the git and jj probes need, and the normalised Anthropic key
and base URL. The 46-case escape matrix and the audit corpus in `verify/` do
not exercise this path. At the time of writing logic uses no child process,
network or environment beyond what the cage allows, so nothing is exposed
today; the exposure is latent (a future logic bug or a compromised dependency
would run unwalled). It was accepted for hosts the maintainer controls, which
already ran the uncaged fork before the sync, and only when Bun and
`CLAUDE_HUD_IN_PROCESS=1` are both set. Upstream has no equivalent and the cage
is its security boundary, so this stays fork-only and off by default. Re-check
it at every upstream sync: that `respond` in `src/main.ts` still matches the
cage's entry, that logic still reads no environment beyond the cage list, and
that the probes still work with the cut environment.

## Fork-only transcript check

Upstream's transcript cursor resumes when the saved offset is still just past
a newline. The fork also stores a fingerprint of the bytes before the offset
(all of them up to 1 MiB, then 16 evenly spaced 4 KiB windows) and rereads the
transcript when it differs, so an early record rewritten in place cannot leave
stale totals behind. A rewrite of a larger file that leaves every sampled
window intact is the accepted blind spot. On a 250 MB file the windows cover
about 64 KiB (0.026%), so a rewrite inside an unsampled region of a large file
is not detected. It is a bounded hardening of upstream
logic with no configuration to express it; offer it upstream before carrying it
longer than one sync.

## Host statusline wiring

Full host installation (bun, checkout, `statusLine`, and the standard display
configuration) is in [docs/host-install.md](docs/host-install.md).

Hosts run this fork by pointing `statusLine.command` in `~/.claude/settings.json`
directly at a local checkout:

```text
"$HOME/Project/sympoies/claude-hud/src/index.ts"   (bun)
```

That path is the only thing that delivers the fork's rendering changes. The
installed `claude-hud` plugin supplies the `/hud` skill only; it does not feed
the statusline, and the skill's files are identical to upstream's, so the
marketplace a host installs from does not affect what the HUD renders. Unless
the in-process render below is selected, the HUD logic runs on Node 22.18+
even when Bun launches it.

- Do not run `hud install` (the `/hud` skill's install step) on a host wired
  this way. It copies a launcher to `<config dir>/plugins/claude-hud/` and
  rewrites `statusLine.command` to run the highest version found under
  `~/.claude/plugins/cache/*/claude-hud/*/`, which silently detaches the
  statusline from the checkout — the HUD keeps working, so the loss of the
  fork's rendering is easy to miss.
- Recover by restoring the checkout path above; no reinstall is needed.
- Installing this fork as a second marketplace does not protect against that.
  Both copies would land under the same `plugins/cache/*/claude-hud/*/` glob and
  the winner would be decided by version number, so prefer a single marketplace.

## Working agreement

- Read [`CLAUDE.md`](CLAUDE.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md) for
  architecture and commands, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for the upstream contribution shape.
- Inspect affected parsers, renderers, fixtures, snapshots, and plugin metadata
  before editing. Prefer focused behavior tests.
- Run `npm run typecheck` and `npm test` before delivery. Upstream has no build
  step; Node runs the TypeScript in `src/` directly.
- Deliver fork changes through the governed managed-worktree and PR flow. Do
  not submit a third-party upstream issue or PR without a separate human
  decision under the upstream-contribution policy.
