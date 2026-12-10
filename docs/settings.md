# Portable settings

Run `npm run build` and `npm start` from the workspace, then open `http://127.0.0.1:3210/settings`. Set `PRAXIS_PORT` to change the loopback port.

In the [packaged desktop](desktop/README.md), open **Settings** or run `/settings`. It reads the same existing settings file and saves through the local host's validation and atomic replacement. See the [native Reports and Settings workflow](reports.md#verify-the-packaged-views) for restart and upgrade checks.

The editor reads and saves one versioned JSON file at `$XDG_CONFIG_HOME/praxis/settings.json` or `~/.config/praxis/settings.json`. Set `PRAXIS_CONFIG_FILE` to use a different file. A fresh install reads defaults and creates the file on the first save. Move or back up this file to transfer the preferences, and use the settings screen or a text editor to update it. The settings service validates the full document before saving and preserves the previous file when validation fails.

The file records selected Axiom profiles, the Hermes manager profile and model, worker runtime and model preferences, optional task budget caps, engineering memory, and automatic visual presentation. A blank model follows the selected runtime's default. An unset budget leaves the corresponding Praxis cap unspecified.

Operators can grant an MCP client access to selected [presentation settings](mcp/README.md#presentation-settings). Praxis serializes settings writes with a small hidden writer-lock file beside the JSON. The writer lock holds no settings. Reads work without it. Open the saved file or a fresh Settings view to see persisted changes.

Open **Settings → Appearance → Theme** in the desktop app to choose **Dark** or **Light**. The app applies the saved appearance across views and restores it at launch. Older settings files use Dark. Saving the other Settings fields preserves the current theme.

The [Reports view](reports.md) can add local reporting preferences to the same file. Existing configuration files without these preferences use report defaults. Saving through the general editor preserves report preferences and history settings.

Only the declared preference fields are accepted. Keep tokens and other credentials in the selected host's native credential configuration. Axiom, memory and automatic presentation have independent preferences. Host authentication and permissions apply regardless of the Axiom setting. Runtime integrations own profile activation, model availability and budget enforcement.

Manual engineering notes use a selected vault and a project grant in the MCP authority file. Turn off **Enable engineering memory** to pause note access and sourced project knowledge while retaining the stored material. [Project memory setup](mcp/README.md#project-memory)

## Workspaces

In the desktop **Settings**, open **Manage workspaces**. Name a work or personal workspace and use the suggested folder, enter a different path, or choose a folder. Praxis prepares and shows the workspace’s checkouts, cache, knowledge, state, and artifacts under its `praxis` directory. Use **Active workspace** to switch between registered folders.

The local operational database restores the selected workspace and its onboarding choices after restart. **Defer repository selection** saves that choice for the active workspace. **Resume repository selection** clears the deferral. The same Settings view shows the saved milestones and folder availability. Directory organization keeps the locations distinct. Provider permissions and runtime isolation are enforced separately by their owning services.

Praxis prepares one registration at a time and saves the selection after checking the managed folders. If preparation fails, the message identifies when empty folders from the attempt were kept. An interrupted preparation can be retried after the process that held it exits.

Open **Settings → Workspaces → Project knowledge**, select a registered checkout, and choose **Refresh from Git**. Praxis inspects the committed revision using an installed local Git executable. The view shows the inspected commit, source paths and blob identities, observed history, and inferred or unknown relationships. Confirm an evidence-backed fact to record your review. A changed peer or repository alias hides the affected facts and leaves unrelated evidence visible. Refresh to replace stale evidence and retain its superseded inspection. [Scoped task retrieval](mcp/README.md#sourced-repository-facts)

Under **Worker project preparation**, choose on-demand preparation, reuse of compatible downloads with the same package manager, or a separate migration evaluation. Praxis prepares only approved workers and installs into each checkout using its declared package manager and lockfile. Compatible caches are checked against the platform, runtime and input files. Check preparation and application receipts in Overview. [Worker preparation](hermes/worker.md#project-preparation)

**Coordinated tasks** is off by default. Enable it for the selected workspace and set the concurrent attempt limit when you want a coordinator and separate role checkouts. The **Concurrent worker application checks** setting controls application verification capacity separately. [Coordinate a task](hermes/worker.md#coordinate-a-task)

The operational database holds workspace records. Portable preferences live in the settings file. Praxis authority stores hold local credentials and Hermes manages its provider sign-in in the selected native home. Windows manages WebView2 and the application installation. To verify the registry and project knowledge from a clean build, run `node --test tests/workspaces.test.mjs tests/project-knowledge.test.mjs` and `npm run test:desktop`.
