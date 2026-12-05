import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { defaultReportPreferences, readSettings, reportPreferencesSchema, settingsSchema, updateSettings } from "@praxis/settings";
import type { Settings } from "@praxis/settings";
import { z } from "zod";

const cardsField = "display.autoPresent";
const metricsField = "reports.visibleMetrics";
const themeField = "display.theme";
const writableField = z.enum([cardsField, metricsField]);
const readableField = z.enum([...writableField.options, themeField]);
const cardsValue = settingsSchema.shape.display.shape.autoPresent;
const metricsValue = reportPreferencesSchema.shape.visibleMetrics;

export const settingsGrantSchema = z.strictObject({
  read: z.array(readableField).max(readableField.options.length)
    .refine(fields => new Set(fields).size === fields.length, "Readable settings fields must be unique."),
  write: z.array(writableField).max(writableField.options.length)
    .refine(fields => new Set(fields).size === fields.length, "Writable settings fields must be unique."),
});
type SettingsGrant = z.infer<typeof settingsGrantSchema>;
type WritableField = z.infer<typeof writableField>;
type SettingOperation = () => Promise<Record<string, unknown>>;

export class SettingsToolError extends Error {
  constructor(readonly code: "forbidden" | "invalid_setting", message: string) {
    super(message);
  }
}

function readValue(current: Settings, field: WritableField) {
  switch (field) {
    case cardsField:
      return current.display.autoPresent;
    case metricsField:
      return (current.reports ?? defaultReportPreferences()).visibleMetrics;
  }
}

function settingChange(field: WritableField, value: unknown): (current: Settings) => Settings {
  switch (field) {
    case cardsField: {
      const parsed = cardsValue.safeParse(value);
      if (!parsed.success) throw new SettingsToolError("invalid_setting", "Automatic card presentation requires a Boolean.");
      return current => ({ ...current, display: { ...current.display, autoPresent: parsed.data } });
    }
    case metricsField: {
      const parsed = metricsValue.safeParse(value);
      if (!parsed.success) throw new SettingsToolError("invalid_setting", "Provide a list of distinct supported report metrics.");
      return current => ({ ...current, reports: { ...(current.reports ?? defaultReportPreferences()), visibleMetrics: parsed.data } });
    }
  }
}

export function registerSettingsTools(
  mcp: McpServer, path: string, grant: SettingsGrant, reply: (operation: SettingOperation) => Promise<CallToolResult>, authorize: () => void,
): void {
  if (grant.read.length) {
    mcp.registerTool("read_setting", {
      description: `Read an operator-granted presentation setting. Readable fields for this principal are ${grant.read.join(", ")}.`,
      inputSchema: z.strictObject({ field: readableField }),
      annotations: { readOnlyHint: true },
    }, ({ field }) => reply(async () => {
      if (!grant.read.includes(field)) throw new SettingsToolError("forbidden", "This principal cannot read that setting.");
      if (field === themeField) return { field, value: "dark", writable: false };
      return { field, value: readValue(await readSettings(path), field), writable: grant.write.includes(field) };
    }));
  }

  if (grant.write.length) {
    mcp.registerTool("update_setting", {
      description: `Save an operator-granted presentation setting. Writable fields for this principal are ${grant.write.join(", ")}.`,
      inputSchema: z.strictObject({
        field: writableField,
        value: z.union([cardsValue, metricsValue]).describe("Boolean for automatic cards or a list of supported metric names."),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    }, ({ field, value }) => reply(async () => {
      if (!grant.write.includes(field)) throw new SettingsToolError("forbidden", "This principal cannot change that setting.");
      const saved = await updateSettings(path, settingChange(field, value), authorize);
      return { field, value: readValue(saved, field), writable: true };
    }));
  }
}
