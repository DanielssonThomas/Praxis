import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { SettingsWriterError, withSettingsWriter } from "./writer-lock.js";
export type { ReportMetric } from "./models/settings.model.js";

const identifier = z.string().max(80).regex(
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
  "Use lowercase letters and digits separated by dots, underscores or hyphens.",
);
const model = z.string().max(120).regex(
  /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/,
  "Enter a model identifier using letters, digits, dots, underscores, colons, slashes or hyphens.",
).nullable();
const workerRuntimes = ["codex", "claude", "hermes"] as const;
const projectPreparationSchema = z.enum(["on_demand", "compatible_downloads", "evaluate_migration"]);
export type ProjectPreparationMode = z.infer<typeof projectPreparationSchema>;
export const displayThemeSchema = z.enum(["dark", "light"]);
export type DisplayTheme = z.infer<typeof displayThemeSchema>;
export const defaultDisplayTheme: DisplayTheme = "dark";

export const reportMetrics = [
  "prsOpened", "prsMerged", "ticketsCompleted", "taskMinutes", "tokens", "costUsd", "interventions",
] as const;
export const reportDaysSchema = z.literal([7, 30, 90]);
export type ReportDays = z.infer<typeof reportDaysSchema>;
export const reportPreferencesSchema = z.strictObject({
  collectionEnabled: z.boolean(),
  retentionDays: reportDaysSchema,
  visibleMetrics: z.array(z.enum(reportMetrics)).max(reportMetrics.length)
    .refine((metrics) => metrics.length === new Set(metrics).size),
  allowExport: z.boolean(),
  allowClearHistory: z.boolean(),
});
export type ReportPreferences = z.infer<typeof reportPreferencesSchema> & { clearedBefore?: string };

export function defaultReportPreferences(): ReportPreferences {
  return {
    collectionEnabled: true, retentionDays: 90, visibleMetrics: [...reportMetrics],
    allowExport: false, allowClearHistory: false,
  };
}

export const settingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  policy: z.strictObject({
    axiomEnabled: z.boolean(),
    profiles: z.array(identifier).max(20),
  }),
  manager: z.strictObject({
    runtime: z.literal("hermes"),
    profile: identifier,
    model,
  }),
  worker: z.strictObject({ runtime: z.enum(workerRuntimes), model }),
  budgets: z.strictObject({
    maxTaskTokens: z.int().positive().nullable(),
    maxTaskUsd: z.number().nonnegative().nullable(),
  }),
  memory: z.strictObject({ enabled: z.boolean() }),
  display: z.strictObject({ autoPresent: z.boolean(), theme: displayThemeSchema.optional() }),
  projectPreparation: projectPreparationSchema.optional(),
  workerApplicationCapacity: z.int().min(1).max(4).optional(),
  reports: reportPreferencesSchema.safeExtend({ clearedBefore: z.iso.datetime().optional() }).optional(),
});
export type Settings = z.infer<typeof settingsSchema>;

export class SettingsError extends Error {
  constructor(
    readonly code: "invalid_settings" | "read_failed" | "write_failed",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SettingsError";
  }
}

export function defaultSettings(): Settings {
  return {
    schemaVersion: 1,
    policy: { axiomEnabled: true, profiles: [] },
    manager: { runtime: "hermes", profile: "praxis-manager", model: null },
    worker: { runtime: "codex", model: null },
    budgets: { maxTaskTokens: null, maxTaskUsd: null },
    memory: { enabled: true },
    display: { autoPresent: true },
  };
}

export function settingsPath(): string {
  const configDirectory = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return process.env.PRAXIS_CONFIG_FILE || join(configDirectory, "praxis", "settings.json");
}

export function parseSettings(value: unknown): Settings {
  const parsed = settingsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map(({ path, message }) => `${path.join(".") || "settings"} — ${message}`);
  throw new SettingsError("invalid_settings", problems.join("\n"));
}

export async function readSettings(path: string): Promise<Settings> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return defaultSettings();
    throw new SettingsError("read_failed", "Could not read settings. Check the file and its permissions.", { cause: error });
  }

  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    throw new SettingsError("invalid_settings", "Settings must contain valid JSON. Correct the file and reload.", { cause: error });
  }
  return parseSettings(value);
}

async function replaceSettings(path: string, settings: Settings, authorizeReplacement?: () => void): Promise<Settings> {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  const writeFailed = (cause: unknown) => new SettingsError("write_failed", "Could not save settings. Check the file and directory permissions.", { cause });

  try {
    await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 })
      .catch(error => { throw writeFailed(error); });
    // The writer holds the lock. Commit without yielding after the final authority check.
    authorizeReplacement?.();
    try { renameSync(temporary, path); } catch (error) { throw writeFailed(error); }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return settings;
}

async function writeSettings(path: string, operation: (file: string) => Promise<Settings>): Promise<Settings> {
  try {
    return await withSettingsWriter(path, operation);
  } catch (error) {
    if (!(error instanceof SettingsWriterError)) throw error;
    throw new SettingsError("write_failed", "Could not save settings. Check the file and directory permissions or retry shortly.", { cause: error });
  }
}

export async function saveSettings(path: string, value: unknown): Promise<Settings> {
  const settings = parseSettings(value);
  return writeSettings(path, file => replaceSettings(file, settings));
}

export function updateSettings(path: string, update: (current: Settings) => Settings, authorizeReplacement?: () => void): Promise<Settings> {
  return writeSettings(path, async file => replaceSettings(file, parseSettings(update(await readSettings(file))), authorizeReplacement));
}

export function setWorkerRuntime(path: string, runtime: Settings["worker"]["runtime"]): Promise<Settings> {
  return updateSettings(path, current => ({ ...current, worker: { ...current.worker, runtime } }));
}
