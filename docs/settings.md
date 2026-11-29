# Portable settings

Run `npm run build` and `npm start` from the workspace, then open `http://127.0.0.1:3210/settings`. Set `PRAXIS_PORT` to change the loopback port.

In the [packaged desktop](desktop.md), open **Settings** or run `/settings`. It reads the same existing settings file and saves through the local host's validation and atomic replacement. See the [native Reports and Settings workflow](reports.md#verify-the-packaged-views) for restart and upgrade checks.

The editor reads and saves one versioned JSON file at `$XDG_CONFIG_HOME/praxis/settings.json` or `~/.config/praxis/settings.json`. Set `PRAXIS_CONFIG_FILE` to use a different file. A fresh install reads defaults and creates the file on the first save. Move or back up this file to transfer the preferences, and use the settings screen or a text editor to update it. The settings service validates the full document before saving and preserves the previous file when validation fails.

The file records selected Axiom profiles, the Hermes manager profile and model, worker runtime and model preferences, optional task budget caps, engineering memory, and automatic visual presentation. A blank model follows the selected runtime's default. An unset budget leaves the corresponding Praxis cap unspecified.

The [Reports view](reports.md) can add local reporting preferences to the same file. Existing configuration files without these preferences use report defaults. Saving through the general editor preserves report preferences and history settings.

Only the declared preference fields are accepted. Keep tokens and other credentials in the selected host's native credential configuration. Axiom, memory and automatic presentation have independent preferences. Host authentication and permissions apply regardless of the Axiom setting. Runtime integrations own profile activation, model availability and budget enforcement.

Engineering memory requires a user-selected directory and manager project grant in the MCP authority file. Turn off **Enable engineering memory** to pause manager access and retain the notes. [Project memory setup](mcp.md#project-memory)

## Workspaces

In the desktop **Settings**, open **Manage workspaces**. Name a work or personal workspace and use the suggested folder, enter a different path, or choose a folder. Praxis prepares and shows the workspace’s checkouts, cache, knowledge, state, and artifacts under its `praxis` directory. Use **Active workspace** to switch between registered folders.

The local operational database restores the selected workspace and its onboarding choices after restart. **Defer repository selection** saves that choice for the active workspace. **Resume repository selection** clears the deferral. The same Settings view shows the saved milestones and folder availability. Directory organization keeps the locations distinct. Provider permissions and runtime isolation are enforced separately by their owning services.

Praxis prepares one registration at a time and saves the selection after checking the managed folders. If preparation fails, the message identifies when empty folders from the attempt were kept. An interrupted preparation can be retried after the process that held it exits.

Workspace records stay with the local operational database, while portable preferences stay in the settings file and credentials stay in the host’s authority stores. To verify the registry from a clean build, run `node --test tests/workspaces.test.mjs` and `npm run test:desktop`.
