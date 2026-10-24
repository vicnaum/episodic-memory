# Codex Support

Episodic Memory supports Codex as a native plugin starting with `codex-cli 0.130.0`.

That version is the support floor because this plugin depends on all of these Codex surfaces:

- plugin manifests and plugin MCP loading
- plugin lifecycle hooks
- hook trust state in `hooks.state`
- app-server `thread/fork` with `ephemeral: true` for Codex-native summarization
- Codex rollout JSONL transcripts in `$CODEX_HOME/sessions`

## Install and Enable

Install the plugin through the normal Codex plugin workflow or a marketplace entry. For local development, this repo can be added as a local marketplace:

```bash
npm run build
npm run package:codex
codex plugin marketplace add /path/to/episodic-memory
```

Then start Codex, open `/plugins`, and install/enable `episodic-memory` from `Episodic Memory Dev`.

Run `npm run package:codex` again after changing the source. The local
marketplace installs the clean export in `tmp/codex-plugin`, so developer
dependencies and caches are not copied into the plugin.

Enable plugin hooks:

```bash
codex features enable plugin_hooks
```

Start Codex and open the hook manager:

```text
/hooks
```

Review the Episodic Memory `SessionStart` hook and press `t` to trust it. New or modified unmanaged hooks do not run until trusted. After the hook is trusted, Enter or Space can toggle it enabled or disabled.

Codex stores hook trust like this in `$CODEX_HOME/config.toml`:

```toml
[hooks.state."episodic-memory@test:hooks/hooks.json:session_start:0:0"]
trusted_hash = "sha256:..."
```

If the plugin changes the hook command or normalized hook config, Codex marks the hook modified and requires review again.

### Codex 0.164 and later

Current Codex uses the `hooks` feature; `plugin_hooks` is listed as removed.
Use `codex features enable hooks` on these versions. The doctor recognizes both
the current flag and the older plugin-specific flag.

Codex now fingerprints the complete plugin bundle before running an approved
hook. npm's `node_modules/.bin` symlinks inside a plugin cause an
`unsupported plugin entry type` error. Downloads into the bundle can also
invalidate its approval.

The Codex hook and MCP server use `cli/codex-runtime.js`. It copies the runtime
code into `$EPISODIC_MEMORY_CONFIG_DIR/plugin-runtimes/<content-hash>` (by
default `~/.config/superpowers/plugin-runtimes/`) and installs the committed
lockfile there with `npm ci --omit=dev`. Dependencies and embedding model
downloads stay outside the approved plugin. The hash includes runtime source,
the lockfile, platform, architecture, and Node's native module ABI. Hook and MCP
startup share an installation lock. A failed install is retried on the next
launch.

To prepare dependencies before the MCP connection or hook timeout starts, run
this once from the installed plugin directory:

```bash
node cli/codex-runtime.js setup
```

After upgrading from an older installation, install the updated plugin and
review/trust its new hook in `/hooks`. Do not copy `node_modules` into the
plugin bundle. Existing sessions with the old MCP process need to be restarted
to load the repaired server.

## Verify

Run:

```bash
episodic-memory doctor codex
```

The doctor checks:

- Codex version is at least `0.130.0`
- `$CODEX_HOME/sessions` exists
- `plugins` and `plugin_hooks` are enabled
- `codex mcp list` shows `episodic-memory` enabled
- the memory database and hook/background sync log paths

Hook and background sync output is written to:

```text
$EPISODIC_MEMORY_CONFIG_DIR/logs/episodic-memory.log
```

or, by default:

```text
~/.config/superpowers/logs/episodic-memory.log
```

## End-to-End Test

The real Codex E2E test is opt-in because it starts live Codex sessions and uses the configured model/account.

```bash
npm run build
EPISODIC_MEMORY_RUN_CODEX_E2E=1 npm run test:codex-e2e
```

The test creates an isolated temporary `CODEX_HOME`, copies your existing Codex auth file into it, copies the plugin into Codex's plugin cache shape, enables and trusts the plugin hook, starts Codex sessions inside `tmux`, and verifies:

- sessions are archived
- summaries are generated
- the SQLite index is created
- a later Codex session uses the Episodic Memory MCP search tool and finds the earlier marker

## Summaries

Codex summaries use `codex app-server`, `thread/fork`, and `ephemeral: true`. This matters: `codex exec --ephemeral resume <session>` was tested and still appended to the resumed rollout, so it is not the quality bar for summarization.

If the Codex app-server summarizer is unavailable or below the support floor, Episodic Memory logs the reason and falls back to transcript-text summarization instead of silently skipping the conversation.
