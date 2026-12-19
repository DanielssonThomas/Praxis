# Praxis desktop development

Use Node.js 24.22.3 from [`.node-version`](../../.node-version) and its bundled npm 11.19.1. The npm lockfile pins Angular 21.2.26, Angular CLI and builder 21.2.31, TypeScript 5.9.3 and Playwright 1.65.1.

```sh
npm ci
npm run start:desktop
npm run build:desktop
npm run check:desktop-composition
npm exec -- playwright install chromium
npm run test:desktop
```

The Angular CLI handles the single frontend application in the existing npm workspace. The current build and CI have no project orchestration requirement that needs Nx. The production build writes the web assets for Tauri to `apps/desktop/dist/browser`. The app uses hash-based Angular routing so the same bundled entry point serves every route.

Desktop routes live in `apps/desktop/src/app/shell`, and routed views live in `apps/desktop/src/app/pages/<view>`. Keep each page’s component, template, styles, and browser checks together. Pages compose domain libraries from `apps/desktop/src/libs/<domain>` through their `index.ts` entry points. Shared components live in capability folders under `libs/ui`, and `libs/shell` owns the persistent shell and command bar. Use `models/*.model.ts` for named domain contracts and keep implementation helpers beside the owning component or service. The generated bridge contracts stay in `src/generated`.

Follow Axiom's pinned [Atomic UI profile](https://github.com/DanielssonThomas/Axiom/blob/96014e73ca14111be83c448898e41559f0f87f88/profiles/ui-atomic/PROFILE.md). Components import strictly lower layers in the atom, molecule, organism and template hierarchy. The composition check reads the TypeScript dependencies and verifies layer direction, library entry points and colocated component resources. The shell browser suite exercises the built output at 1280 × 800 and 360 × 620 for layout, keyboard focus, command feedback and draft restoration. Set `PRAXIS_UI_EVIDENCE_DIR` to retain Playwright traces. CI uploads them from the Angular desktop shell job.

For the existing Node host's browser surface and integration commands, see [application shell](../shell.md).

## Linux x64 native development package

Install the [Tauri Linux build dependencies](https://v2.tauri.app/start/prerequisites/#linux), including WebKitGTK 4.1, GTK 3, a C compiler and pkg-config. Use Rust 1.100.0 with rustfmt and Clippy, selected by `apps/desktop/src-tauri/rust-toolchain.toml`. Install the official Linux x64 Node.js archive for the pinned version and add its `bin` directory to your path. The packaging script copies that runtime and the archive's `LICENSE` into the development package.

```sh
npm ci
npm run package:desktop
```

The npm lockfile pins the Tauri CLI and frontend API. Cargo.lock pins the Rust dependencies. The package command builds both the Angular app and the existing host, stages the host's locked production dependencies, and produces the amd64 development `.deb` under `apps/desktop/src-tauri/target/debug/bundle/deb` unless Cargo's target directory is overridden. The desktop launcher opens the bundled Angular app in one window. Tauri starts the packaged Node host on an operating-system-selected loopback port and the window reports startup failure and exposes retry. The local host still owns credentials, authorization and operational storage. Closing Praxis releases the process it launched. Hermes remains independently managed.

## Native Windows and macOS builds

Use the official Node.js archive for the pinned version and your build machine's architecture. Windows uses the ZIP distribution, the MSVC Rust toolchain and Microsoft Edge WebView2. macOS uses the macOS tar archive and Xcode command-line tools. Use the native Rust toolchain matching the Node.js process. [Tauri build prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci
npm run package:native --workspace @praxis/desktop -- --release
```

On Windows, run the setup executable under `apps/desktop/src-tauri/target/release/bundle/nsis`, then open **Praxis** from Start. On macOS, open the image under `apps/desktop/src-tauri/target/release/bundle/dmg` and copy Praxis to Applications. The paths use `CARGO_TARGET_DIR` when set. These builds include a native Node runtime and start it on loopback.

The macOS v1.0.0 candidate builds target macOS 15 or later. Open the CI run for the desired revision and download the `praxis-macos-ARM64` or `praxis-macos-X64` artifact (the name ends with the revision). Extract the ZIP and run `shasum -a 256 -c SHA256SUMS` in the extracted directory. It contains the DMG, its build receipt and the archived host inputs for signing. The public v1.0.0 release currently contains the Linux installer. Signing and notarization are tracked in PAX-10.

Open **Menu → Setup** to see the detected platform, runtime versions, and connection. macOS distribution requires signing and notarization before release.

## Native validation

```sh
npm run build:desktop
npm run check:desktop-rust
cd apps/desktop/src-tauri
cargo fmt --all -- --check
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

Keep `main.rs` focused on starting the executable and `lib.rs` on composing the app. Commands acquire managed resources and delegate work. Services own process and network operations, and state owns managed resources and synchronization. Keep handwritten Rust files around 400 lines and below 500 by default. Document any exception in the owning module and validation report. The workspace check verifies line counts, keeps direct infrastructure imports out of entry points and commands, and keeps Tauri imports out of services and state.

The packaged lifecycle smoke uses `WebKitWebDriver` from the distribution's WebKitGTK package, Xvfb, Xauth, Openbox, xdotool, `xprop` from x11-utils, `ss` from iproute2, and the pinned [Hermes runtime](../hermes/manager.md). Run it from the repository root. Provide absolute paths to the development package and to the test Hermes executable. The test extracts the package to a disposable directory, checks the window frame and controls, and verifies that a real Hermes run with a scripted loopback provider continues across native app closure and reopen.

```sh
PRAXIS_DESKTOP_DEB=/absolute/path/to/Praxis_0.1.0_amd64.deb \
PRAXIS_HERMES_BIN=/absolute/path/to/hermes \
GDK_BACKEND=x11 xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- \
  sh -c 'openbox >/dev/null 2>&1 & npm run test:desktop:live'
```

Set `PRAXIS_DESKTOP_EVIDENCE_DIR` to capture failure and recovery screenshots.

## Desktop IPC

Rust owns the Serde wire models and Tauri command signatures. Register commands in `src-tauri/src/commands/mod.rs` so Tauri Specta derives invocation and TypeScript bindings from the same list. Keep the window permissions in `src-tauri/capabilities/main.json` scoped to the registered commands that the shell uses. Angular components use the dedicated bridge in `src/app/native`.

```sh
npm run build:desktop
npm run generate:desktop-ipc
npm run check:desktop-ipc
npm run test:desktop-ipc-drift
```

Generation writes `apps/desktop/src/generated/desktop-ipc.ts`. Check in that output with the Rust change. The check generates into a temporary directory, compares the result with the checked-in file and exits with an error on drift. The drift regression changes a temporary copy and verifies the same comparison rejects it. CI runs both checks on Linux.

The readiness command queries the supervised Node host and returns the running Node version when it is ready. Starting returns a null version and a bounded retry interval in milliseconds. The ready reply omits the retry interval. The Rust interval is a `u16`, which JavaScript represents exactly. Errors use stable codes and redacted messages. The native smoke verifies the displayed state against the running sidecar version.

## Local setup

For the default desktop route, use **Setup** below; it can reuse a verified Hermes Agent 0.23.5 or newer. To check a specific launcher without changing a profile, run `/absolute/path/to/hermes --version` (on Windows, use the absolute path to `hermes.exe`). If it is older, let Setup prepare its own runtime rather than replacing an active profile. The separate standalone [Manager](../hermes/manager.md) and [Worker](../hermes/worker.md) installers require Hermes Agent 0.23.3; their validation fixtures use isolated profiles.

Praxis shows only **Setup** while the named Hermes Manager is disconnected. The app keeps the requested URL and withholds workspace navigation, Activity, and the command bar. An already verified connection lets a fresh window open its requested workspace view. From the connected workspace, use **Menu → Setup**, `/setup`, or `/su` to review setup again.

1. Review **Requirements**. Praxis detects the operating system, reports the Node.js version included in its installer, and checks for system Node.js and Hermes Agent. Setup reuses Hermes Agent 0.23.5 or newer after verifying its launcher. The pinned Axiom v1 policy comes with the installer.
2. Choose the model provider for `praxis-manager` and `praxis-worker`. **Detected Hermes model** uses the currently configured model when its API key or local endpoint is available. **Codex subscription (Hermes)** uses the shared sign-in in your Hermes home. If no sign-in is saved, **Sign in with ChatGPT** starts Hermes's browser authorization. On a fresh device, check **Sign in to ChatGPT after installing Hermes** and approve the installation first. Hermes owns the browser callback, saves the grant, and manages refresh. Setup also discovers local models exposed by Ollama on port 11434 or an OpenAI-compatible server on port 1234. [Hermes credential pools](https://hermes-agent.nousresearch.com/docs/user-guide/features/credential-pools)
3. Set each profile's model and reasoning effort. With a saved Codex sign-in, Setup loads Hermes's account catalog. With an OpenAI or Claude API key, **Refresh models** loads the API account catalog. Codex and OpenAI prefer GPT-6.2 Sol at high effort for Manager and GPT-6.1 Terra at medium effort for Worker. Claude prefers Opus 5.5 at high effort and Sonnet 5.5 at medium effort. Setup picks from the returned options when a preferred model or effort is unavailable. For API-key access, use the browser links to create an API key or check subscription API-credit eligibility. [ChatGPT API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits), [Claude API credits](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers)
4. Review **Agent setup import** when Setup finds local Codex CLI or Claude Code configuration. **Import existing agent setup** and every eligible item start selected. Clear a source, an item for a specific profile, or the whole toggle. Choose **Approve and set up** to confirm the displayed choices. The progress screen shows the current step while Praxis downloads Hermes when needed, prepares both profiles, and saves separate operator, gateway, and scoped MCP credentials. For **Codex subscription (Hermes)**, Praxis adds the two named profiles to the Hermes home and uses its shared sign-in. The app keeps its task board in its own data directory. Other selections prepare both profiles in the app's data directory. Setup checks hosted API selections with the configured key.

On Windows x64, **Hermes prepared work** checks whether the selected runtime supports reviewed worker controls. For a new connection, select **Use the verified Hermes worker runtime for this connection** to prepare and use the app-owned runtime alongside an installed Hermes. For an existing managed connection, choose **Approve staging the worker runtime** to download and verify the candidate while the current connection continues to run. The staged candidate requires its own activation review for the existing connection.

To stage the runtime for an existing connection on a separate local drive, choose **Choose runtime folder** in Settings. Review the available space, required runtime space and estimated installation peak. **Approve staging in this folder** creates a new owned runtime directory beneath that folder. Praxis keeps the activation and recovery receipts with its current Setup and checks the physical volume again on restart. The connection, board, profiles and workspace files keep their locations.
5. Choose **Go to workspace** in the completion dialog. On first use, name a work or personal workspace and choose its folder. Use **Scan selected folders** to inventory only the roots you picked. Choose the checkouts to register and give them useful aliases. Registration records the current checkout paths. If setup fails, the dialog explains the problem and offers **Back to Setup**.
6. Praxis opens Manager with the operator access saved on the device. After the first registration, Manager starts one `/init` against the selected workspace and shows its saved status. Use `/init` again to check current sources. **Defer discovery** opens Manager immediately. To continue later, use **Settings → Workspaces → Resume repository selection**.

During ChatGPT sign-in, complete the browser prompt and return to Setup. Setup shows the current attempt and waits for verified sign-in. **Cancel sign-in** stops the attempt. If it fails or expires, start a fresh sign-in from Setup.

Setup saves your import choice, including an opt-out, across app restarts. An updated source preview needs fresh approval. Read **Agent import results** to see what was imported or skipped and which items need attention. For a conflict or partial import, use **Back to Setup**, follow the item's guidance, and choose **Retry import**. Retry works on unresolved items and leaves settled items as they are.

Setup can add compatible skills to either listed profile and merge supported instructions and memory into the Manager's native memory. Eligible MCP definitions go to the Manager. Praxis preserves existing profile settings and [the Worker’s scoped permissions](../hermes/worker.md#imported-skills-in-the-setup-worker). Source files, account sessions, and credentials stay with Codex CLI or Claude Code. When an imported connection needs OAuth, run the `hermes mcp login` command shown in **Agent import results** in the named Hermes profile, then enable the connection. For other connections that require credentials, add them to the named profile before enabling the connection. Connection authorization is separate from the model sign-in you choose in Setup.

Operator access identifies the person opening workspace views and deciding agent requests. The gateway key authenticates Praxis to Hermes. Setup stores model API keys in the dedicated local profile environments and keeps operator and gateway credentials in the native host. Hermes manages the shared Codex grant and refreshes it in the home that owns it. The managed gateways and MCP service bind to localhost and can remain active for ongoing work after the window closes. [Hermes profile logins](https://hermes-agent.nousresearch.com/docs/user-guide/profiles#creating-a-profile)

If Setup reports that the managed Axiom policy needs attention, choose **Approve and set up** to replace the bytes from affected Windows installers. Praxis verifies the shipped inventory and repairs known line-ending changes in its managed profiles while preserving settings and conversation history. If the app reports an invalid packaged policy, reinstall Praxis. If a managed profile contains other policy changes, restore the qualified policy shown in the setup error before retrying.

Use **Advanced setup** for an explicitly configured gateway or a different Manager profile. The manual guide includes the native profile command, a local operator token generator, and the environment settings used by a manually launched host. [Named Manager setup](../hermes/manager.md), [manual operator access](../approvals.md#configure-operator-access)

Node readiness reports the supervised local host. Workspace access requires an authenticated capabilities response from the selected named Manager with run submission and inspection available. The desktop rechecks while visible and shows Setup if the connection is lost. The Manager unlock reads the bounded transcript after operator authentication. [Hermes setup verification](../hermes/manager.md#verify-the-setup)

A managed connection also verifies the running MCP package. Reopening the window reuses an authenticated service with the current build. On Windows, Praxis can replace an exact idle listener after an upgrade when it can verify both native roles, the physical board and the local operation queue. If Setup cannot verify the current service, let active work settle and reopen Praxis. Existing grants, the board and its recorded work remain available to their owners.

Run `node --test tests/runtime/desktop/onboarding.live.mjs` with the package, Hermes 0.23.5, and the display setup from native validation. It checks consent, progress, error recovery, and authenticated turns with disposable profiles and loopback providers. Run `node --test tests/runtime/desktop/setup.live.mjs` with the pinned Hermes 0.23.3 isolated named Manager fixture to check host recovery and returning to Setup when the connection drops; this fixture pin is not the desktop Setup minimum.

On Windows, set `PRAXIS_HERMES_BIN` to the installed Hermes Agent 0.23.5 launcher, then run `node --test tests/runtime/desktop/windows-hermes.live.mjs` after building. The test checks that Setup verifies and reuses the installed runtime for both Praxis profiles in disposable homes.

To exercise agent import from the Windows source checkout, use the same `PRAXIS_HERMES_BIN`, set `PRAXIS_IMPORT_PYTHON` to an absolute path to Python 3.14, and run `node --test tests/runtime/desktop/agent-import-apply.live.mjs`. It exercises fresh review, scoped publication, conflict and retry using disposable profiles. For installed validation, use the packaged importer and Python in the Windows x64 NSIS build and review both fixture sources through Setup in WebView2.

Run `node --test tests/runtime/desktop/axiom-package.live.mjs` to check the qualified bundle under Git automatic line-ending conversion. The packaged Windows run uses `node --test tests/runtime/desktop/axiom-windows.live.mjs`. Build a fixture package with a dedicated Tauri `appDirectoriesOverride` named `praxis-106-fixture-<suffix>`. Set the isolated executable, data root and Hermes launcher through `PRAXIS_TEST_DESKTOP_EXE`, `PRAXIS_TEST_DESKTOP_DATA`, and `PRAXIS_HERMES_BIN`. This run observes Manager access and restart, and alters its fixture policy files to check the failure and repair paths.

Set `PRAXIS_TEST_DESKTOP_DOWNLOAD_EXE` and `PRAXIS_TEST_DESKTOP_DOWNLOAD_DATA` to a second isolated copy for the Windows download and retry scenario. This test downloads the pinned Hermes runtime and uses a disposable loopback provider. The fixture saves PNGs beside the disposable app data directories.

After the workspace build, run the focused host checks for onboarding and prepared tasks.

```sh
node --test tests/workspaces.test.mjs tests/project-knowledge.test.mjs tests/manager/workspace-init.test.mjs
node --test tests/project-preparation.test.mjs tests/manager/delegation.test.mjs
```

For the combined Windows replay, build the x64 NSIS and open the application from a disposable installation. Use a test Git checkout and a permitted provider or loopback fixture. Exercise setup, in-place registration, `/init`, Activity approval, the worker's verified app and resource closure, and restart. Record the Windows build, WebView2, Node and Hermes versions, the exact source commit and installer hash, and separate fixture and live outcomes. [Integrated Windows evidence](https://github.com/DanielssonThomas/Praxis/issues/123)

## Optional checkout relocation

Open **Settings → Manage workspaces → Relocate a checkout**. Select a registered checkout and review its exact paths, related Git metadata and detected activity. **Leave in place** saves the choice and keeps the checkout registered at its current path. **Move checkout** requires a current plan and updates the registered path only after Git verification.

Same-volume moves use Windows PowerShell or, on Linux, the system Python 3 and a filesystem with atomic no-replacement rename support. Praxis checks Git activity and requires related worktrees to be registered in the same workspace. Close any other programs using the folders before confirming. Repositories with submodules, redirected folders or custom Git metadata may require a manual move. After an interrupted move, reopen relocation to reload the recorded paths and verify the result or restore the original location.

## Manager and Overview

Open **Manager** with the verified device session, or enter the local operator credential when connecting manually. Text in the permanent command bar starts a turn on the configured named Hermes profile. The command shortcuts remain available while replies stream. A disconnected turn keeps the original prompt and turn ID in memory for reconnect. Reopening Manager reads the bounded user and assistant transcript from that same authenticated Hermes session. Related cards follow the Node host's work scope and saved automatic presentation preference.

**Overview** reads registered worker sessions using its own operator unlock. Worker output and usage come from the existing host projection, including unavailable usage and truncated replay markers. The native bridge retains each verified operator credential in memory until that view is locked or Praxis closes.

Switch between Manager and Overview through the menu or slash commands. The workspace zooms out into Overview, visible panes arrive in order, and the zoom reverses on return. The command bar and Activity panel stay in place. Reduced motion skips the zoom and pane animations.

Run `npm run test:desktop:manager` with the same package and display setup as the native lifecycle smoke. The driver starts a disposable, pinned named Hermes profile with a scripted local provider, observes Manager and Overview in the bundled window, and verifies both views across reopen.

The production Angular bundle loads its stylesheet as a local asset. Tauri supplies the style nonce that Angular uses for component styles in the packaged window.

## Activity and manual control

Open **Activity** in the shell header to review persisted requests while switching between views. Enter the local operator credential to inspect a request and decide its exact approval. The existing Node approval service checks the current granted scope, native assignment, expiry and decisions before every write.

Expand a worker in **Overview** to see the controls permitted for that session. Take over before sending guidance. Return control after Hermes verifies the delivery or records it in the native transcript. Praxis preserves the manual fence across restart while verification is pending.

Run `npm run test:desktop:control` with the package, pinned Hermes and display setup from native validation. The fixture observes the real worker, persisted Activity decisions, scope and denial, a manual fence across restart, and verified handback.
