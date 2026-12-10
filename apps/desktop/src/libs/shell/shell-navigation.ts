import type { ShellCommand } from "./models/shell-command.model";
import type { ShellView } from "./models/shell-view.model";
import type { ManagerCatalogEntry } from "../../app/native/desktop-bridge.service";

export const views = [
  { id: "manager", label: "Manager", short: "m", section: "workspace" },
  { id: "overview", label: "Overview", short: "o", section: "workspace" },
  { id: "today", label: "Daily plan", short: "d", section: "workspace" },
  { id: "kanban", label: "Kanban", short: "k", section: "workspace" },
  { id: "reports", label: "Reports", short: "r", section: "workspace" },
  { id: "setup", label: "Setup", short: "su", section: "configuration" },
  { id: "health", label: "System health", short: "sh", section: "configuration" },
  { id: "settings", label: "Settings", short: "s", section: "configuration" },
] as const satisfies readonly ShellView[];

export const managerView = views[0];

const slashCommands = [
  ...views.map((view) => ({
    id: view.id,
    label: view.label,
    short: view.short,
    command: { kind: "navigate", view } as const,
  })),
  { id: "reset", label: "Start a fresh Manager conversation", short: undefined, command: { kind: "manager-reset" } as const },
  { id: "init", label: "Refresh workspace knowledge", short: undefined, command: { kind: "manager-prompt", text: "/init" } as const },
  { id: "tools", label: "Hermes toolsets", short: undefined, command: { kind: "manager-toolsets" } as const },
  { id: "daily", label: "Open the plan beside Manager chat", short: undefined, command: { kind: "manager-daily-plan" } as const },
  { id: "update", label: "Update Praxis", short: undefined, command: { kind: "update" } as const },
  { id: "help", label: "Command help", short: "h", command: { kind: "help" } as const },
];

export const commandHelp = slashCommands.map(({ id, short }) => short ? `/${id} (/${short})` : `/${id}`).join(" · ");

const builtin = new Set(slashCommands.flatMap(({ id, short }) => short ? [id, short] : [id]));
const skillName = /^[\p{L}\p{N}_-]{1,256}$/u;

export function matchSlashCommands(value: string, skills: readonly ManagerCatalogEntry[] = []) {
  const query = value.trim().toLowerCase();
  if (!query.startsWith("/") || /\s/.test(query)) return [];
  const prefix = query.slice(1);
  const commands = slashCommands.filter(({ id, short }) => id.startsWith(prefix) || short === prefix);
  if (!prefix || value.trimStart() !== value.trim()) return commands;
  const skillPrefix = prefix.replaceAll("_", "-");
  const suggestions = new Map<string, { id: string; label: string; short: undefined }>();
  for (const { name, description, available } of skills) {
    const id = name.toLowerCase();
    if (available && skillName.test(id) && id.startsWith(skillPrefix) && !builtin.has(id) && !suggestions.has(id)) {
      suggestions.set(id, { id, label: description || "Hermes skill", short: undefined });
      if (suggestions.size === 15) break;
    }
  }
  return [...commands, ...suggestions.values()];
}

export function resolveCommand(value: string, viewId: string, skillsEnabled = false): ShellCommand {
  const command = value.trim().toLowerCase();
  if (command === "") return { kind: "empty" };
  if (command.startsWith("/")) {
    const exact = slashCommands.find(({ id, short }) => command === `/${id}` || short && command === `/${short}`);
    if (exact) return exact.command.kind !== "manager-prompt" || viewId === managerView.id
      ? exact.command : { kind: "unknown" };
    const name = command.slice(1).split(/\s/, 1)[0];
    if (!skillsEnabled || !skillName.test(name) || builtin.has(name)) return { kind: "unknown" };
  }
  return viewId === managerView.id ? { kind: "manager-prompt", text: value } : { kind: "unknown" };
}
