# Install the Praxis Hermes manager

For the default desktop route, use [desktop Setup](../desktop/README.md#local-setup), which reuses a verified Hermes Agent 0.23.5 or newer. This guide instead covers the separate standalone Manager installer, which requires Hermes Agent 0.23.3. Check the intended launcher with `/absolute/path/to/hermes --version` (on Windows, use the absolute path to `hermes.exe`); if it is not 0.23.3, select a separate 0.23.3 launcher with `--hermes-bin` and use a dedicated root, without replacing an active profile. The [standalone Worker](worker.md) uses the same pin. Validation below uses isolated fixture profiles.

Include the `messaging` and `mcp` extras when building Hermes from source. The profile installer uses the same named gateway and scoped Praxis MCP connection on Windows, Linux and macOS. The default manager uses the canonical Axiom core and its six skills from Axiom v1.0.0. [Hermes installation](https://hermes-agent.nousresearch.com/docs/getting-started/installation)

## Install

When Axiom is enabled, use the extracted Axiom v1 runtime on Linux x64. On Windows, macOS and Linux arm64, build a clean checkout of Axiom at `ef35e6f5fb881db878a9547f124f8c28a08b414e` with its pinned package manager using `pnpm install --frozen-lockfile` and `pnpm run build`. Use that checkout as the runtime directory. The installer assembles the artifact with Axiom's assembler and verifies the same pinned Hermes bundle digest on each platform. [Axiom v1.0.0 assets](https://github.com/DanielssonThomas/Axiom/releases/tag/v1.0.0)

Set `PRAXIS_AXIOM_ROOT` to the absolute runtime directory, or supply `--axiom-root`. In the packaged app, use the command under **Setup → Hermes profile → Prepare the Manager profile**. From a Praxis development checkout, run `npm ci` and `npm run build` first.

```sh
node scripts/hermes/install-manager.mjs
```

The installer searches PATH and common local install locations for the native Hermes launcher. Use `--hermes-bin` to select a specific executable, ending in `hermes.exe` on Windows. By default the installer uses a dedicated `hermes-manager` folder beside the [portable settings file](../settings.md). Use `--hermes-home` to select an empty dedicated root or one previously initialized by this installer. The manager name comes from Settings and defaults to `praxis-manager`. Use lowercase letters and digits separated by single hyphens. Pass `--mcp-origin http://127.0.0.1:PORT/mcp` if Praxis MCP listens on a different local port.

The installed profile's `SOUL.md` and native configuration are independently editable. Reinstalls preserve existing edits and the existing Praxis MCP entry. A failed seed leaves the profile unmarked. Restore the seed from [the manager template](../../scripts/hermes/manager-soul.md) before retrying or select a fresh profile name. To replace a previously managed Axiom artifact with the pinned one, rerun with `--update`. Axiom enablement follows the selected profile's existing lifecycle configuration on updates. An enabled and installed bundle can be observed separately from loaded policy in a real native turn.

With `policy.axiomEnabled` disabled, the installer skips Axiom assembly and lifecycle changes and reports `preserved`. Use Axiom's native lifecycle to disable an already installed copy. The installer supports the default core selection. Configure optional architecture profiles through Axiom.

## Connect the installed profile

1. Run the [local Praxis MCP service](../mcp/README.md) with a scoped manager grant. Put that grant's bearer in the named Hermes profile's `.env` as `PRAXIS_MCP_TOKEN`. The installed MCP configuration references the variable. Its value stays local to the profile.
2. Configure the model and its credential in the selected native profile. Set that profile's `API_SERVER_KEY` in its own `.env`. Choose a separate strong local API bearer for the default gateway.
3. Start the native gateway from its explicit default profile under the dedicated root. Set `HERMES_HOME` to the installed root, `API_SERVER_ENABLED=true`, `API_SERVER_HOST=127.0.0.1`, `API_SERVER_PORT` to the chosen local port, and `API_SERVER_KEY` to the default gateway's bearer. Run `hermes -p default gateway run`.
4. Set `PRAXIS_HERMES_ORIGIN` to the named gateway URL, such as `http://127.0.0.1:8642/p/praxis-manager`. Set `PRAXIS_HERMES_API_KEY` to the named profile's bearer. [Hermes connection details](runtime.md)

Launch Praxis from the shell/session where you set these variables and the [operator token and authority configuration](../approvals.md#configure-operator-access). In PowerShell use `$env:NAME = 'value'`. In a POSIX shell use `export NAME='value'`. The [foreground manager endpoint](../manager-foreground.md) authenticates the named connection.

New profiles include instructions for [related task and worker cards](../manager-foreground.md#related-tasks-and-workers). To opt in with an existing editable profile, copy the reference paragraph from the [manager template](../../scripts/hermes/manager-soul.md) into that profile's `SOUL.md`.

## Verify the setup

With a built checkout of Praxis, use Chromium, the Hermes executable from source `caafe5389ae585ef77387a962aee05b1bcf17029` and the pinned built Axiom checkout for the following native smoke test. On Windows, set the same variables with `$env:PRAXIS_HERMES_BIN` and `$env:PRAXIS_AXIOM_ROOT` before running Node. Set `PRAXIS_TEST_CHROMIUM` to use an installed system browser. The fixture creates disposable user and Hermes roots and uses a scripted localhost provider.

```sh
PRAXIS_HERMES_BIN=/absolute/path/to/hermes \
PRAXIS_AXIOM_ROOT=/absolute/path/to/axiom-runtime \
node --test tests/runtime/hermes/manager-install.live.mjs
```

It checks initial installation, reinstall, explicit bundle replacement, preservation of local files, exact Axiom core and skill discovery in a real native request, all four Praxis MCP tool schemas, and authenticated task inspection.

## Workspace initialization

After verified desktop Setup and repository enrollment, Praxis opens Manager and starts the first workspace `/init` for the selected new workspace. Skipping repository discovery leaves ordinary Manager chat available. An existing Manager opens its current conversation. Once a workspace has a registered repository, enter `/init` in Manager to refresh its knowledge.

Praxis checks only registered checkouts and refreshes committed evidence through Project Knowledge when engineering memory is enabled. The managed Hermes skill receives bounded fact summaries with repository aliases, relative source paths and commits. It uses the saved choices to explain optional next steps. The initialization conversation belongs to the selected workspace and named Manager profile. Normal Manager chat and its reset remain available independently.

Each refresh can examine up to eight repositories and prioritizes missing or stale evidence in a rotating selection. The briefing records the registered, included and examined counts. Praxis checks the current workspace, named Manager and saved memory choice when it publishes knowledge and again before sending the native turn. If preparation fails, run `/init` to retry it. Ordinary Manager chat remains available while Praxis verifies the current workspace.

Praxis records the initialization identity before submitting the native run and advances the ready milestone after Hermes reports completion. A restart with a known run ID can observe that run again. If acceptance is uncertain and no run ID was saved, Hermes 0.23.5 offers no read-only lookup by idempotency key. Praxis retains the unresolved attempt and sends no replacement model request. Ordinary Manager chat remains available while the initialization receipt is unresolved.
