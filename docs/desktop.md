# Praxis desktop development

Use Node.js 24.22.3 from [`.node-version`](../.node-version) and its bundled npm 11.19.1. The npm lockfile pins Angular 21.2.26, Angular CLI and builder 21.2.31, TypeScript 5.9.3 and Playwright 1.65.1.

```sh
npm ci
npm run start:desktop
npm run build:desktop
npm run check:desktop-composition
npm exec -- playwright install chromium
npm run test:desktop
```

The Angular CLI handles the single frontend application in the existing npm workspace. The current build and CI have no project orchestration requirement that needs Nx. The production build writes the web assets for Tauri to `apps/desktop/dist/browser`. The app uses hash-based Angular routing so the same bundled entry point serves every route.

`apps/desktop/src/app/shell` owns bootstrap composition, routes and the permanent command bar. Domain views expose an entry point in `features/<domain>/index.ts`; keep components and services that serve only that domain inside it. Use `*.model.ts` for named frontend models and colocate a page's component, template, styles and related checks. The shared UI directory owns reusable primitives. The menu and command bar use the same accessible native button atom.

Follow Axiom's pinned [Atomic UI profile](https://github.com/DanielssonThomas/Axiom/blob/96014e73ca14111be83c448898e41559f0f87f88/profiles/ui-atomic/PROFILE.md). Components import strictly lower layers in the atom, molecule, organism and template hierarchy. The composition check reads the TypeScript dependencies and verifies layer direction, feature entry points and colocated component resources. The shell browser suite exercises the built output at 1280 × 800 and 360 × 620 for layout, keyboard focus, command feedback and draft restoration. Set `PRAXIS_UI_EVIDENCE_DIR` to retain Playwright traces. CI uploads them from the Angular desktop shell job.

For the existing Node host's browser surface and integration commands, see [application shell](shell.md).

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

Open **Menu → Setup** to see the detected platform, runtime version and the bundled profile command for the installed app. Connect a named native [Hermes Manager](hermes-manager.md) after setting up its model and scoped Praxis MCP grant. macOS distribution requires signing and notarization before release.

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

The packaged lifecycle smoke uses `WebKitWebDriver` from the distribution's WebKitGTK package, Xvfb, Xauth, Openbox, xdotool, `xprop` from x11-utils, `ss` from iproute2, and the pinned [Hermes runtime](hermes-manager.md). Run it from the repository root. Provide absolute paths to the development package and to the test Hermes executable. The test extracts the package to a disposable directory, checks the window frame and controls, and verifies that a real Hermes run with a scripted loopback provider continues across native app closure and reopen.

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

Praxis shows only **Setup** while the named Hermes Manager is disconnected. The app keeps the requested URL and withholds workspace navigation, Activity, and the command bar. An already verified connection lets a fresh window open its requested workspace view. From the connected workspace, use **Menu → Setup**, `/setup`, or `/su` to review setup again.

1. **Local host** shows the startup result for the packaged Node.js sidecar. Check the desktop installation and choose **Retry local host** if startup fails.
2. **Hermes profile** uses the detected operating system and installed bundle path for the native profile command. Save the profile name in Setup and match it to the named gateway. Use the same `PRAXIS_MCP_CONFIG_FILE` as Praxis MCP. [Named Manager setup](hermes-manager.md)
3. **Operator access** explains the local operator configuration. Choose **Check connection** to verify the named gateway, then **Open workspace** when connected. Use the original token in Manager after entering the workspace. [Operator access setup](approvals.md#configure-operator-access)

Node readiness reports the supervised local host. Workspace access requires an authenticated capabilities response from the selected named Manager with run submission and inspection available. The desktop rechecks while visible and shows Setup if the connection is lost. The Manager unlock reads the bounded transcript after operator authentication. [Hermes setup verification](hermes-manager.md#verify-the-setup)

Run `node --test tests/runtime/desktop-setup.live.mjs` with the package, pinned Hermes and display setup from native validation. The test temporarily withholds the packaged sidecar, verifies the Setup-only window, saves the selected profile, and opens the workspace after verifying the connection. It uses a disposable Hermes profile and loopback provider, then stops the gateway to check the return to Setup.

## Manager and Overview

Open **Manager** and enter the local operator credential. Text in the permanent command bar starts a turn on the configured named Hermes profile. The command shortcuts remain available while replies stream. A disconnected turn keeps the original prompt and turn ID in memory for reconnect. Reopening Manager reads the bounded user and assistant transcript from that same authenticated Hermes session. Related cards follow the Node host's work scope and saved automatic presentation preference.

**Overview** reads registered worker sessions using its own operator unlock. Worker output and usage come from the existing host projection, including unavailable usage and truncated replay markers. The native bridge retains each verified operator credential in memory until that view is locked or Praxis closes.

Switch between Manager and Overview through the menu or slash commands. The workspace zooms out into Overview, visible panes arrive in order, and the zoom reverses on return. The command bar and Activity panel stay in place. Reduced motion skips the zoom and pane animations.

Run `npm run test:desktop:manager` with the same package and display setup as the native lifecycle smoke. The driver starts a disposable, pinned named Hermes profile with a scripted local provider, observes Manager and Overview in the bundled window, and verifies both views across reopen.

The production Angular bundle loads its stylesheet as a local asset. Tauri supplies the style nonce that Angular uses for component styles in the packaged window.

## Activity and manual control

Open **Activity** in the shell header to review persisted requests while switching between views. Enter the local operator credential to inspect a request and decide its exact approval. The existing Node approval service checks the current granted scope, native assignment, expiry and decisions before every write.

Expand a worker in **Overview** to see the controls permitted for that session. Take over before sending guidance. Return control after Hermes verifies the delivery or records it in the native transcript. Praxis preserves the manual fence across restart while verification is pending.

Run `npm run test:desktop:control` with the package, pinned Hermes and display setup from native validation. The fixture observes the real worker, persisted Activity decisions, scope and denial, a manual fence across restart, and verified handback.
