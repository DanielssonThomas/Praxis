import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { defaultDisplayTheme, defaultReportPreferences, displayThemeSchema, readSettings, reportPreferencesSchema,
  settingsSchema, updateSettings } from "@praxis/settings";
import type { Settings } from "@praxis/settings";
import { z } from "zod";
import type { SettingOperation } from "./models/settings-tools.model.js";

const cardsField = "display.autoPresent";
const metricsField = "reports.visibleMetrics";
const themeField = "display.theme";
const settingsField = z.enum([cardsField, metricsField, themeField]);
const cardsValue = settingsSchema.shape.display.shape.autoPresent;
const metricsValue = reportPreferencesSchema.shape.visibleMetrics;

export const settingsGrantSchema = z.strictObject({
  read: z.array(settingsField).max(settingsField.options.length)
    .refine(fields => new Set(fields).size === fields.length, "Readable settings fields must be unique."),
  write: z.array(settingsField).max(settingsField.options.length)
    .refine(fields => new Set(fields).size === fields.length, "Writable settings fields must be unique."),
});
type SettingsGrant = z.infer<typeof settingsGrantSchema>;
type SettingsField = z.infer<typeof settingsField>;

export class SettingsToolError extends Error {
  constructor(readonly code: "forbidden" | "invalid_setting", message: string) {
    super(message);
  }
}

function readValue(current: Settings, field: SettingsField) {
  switch (field) {
    case cardsField:
      return current.display.autoPresent;
    case metricsField:
      return (current.reports ?? defaultReportPreferences()).visibleMetrics;
    case themeField:
      return current.display.theme ?? defaultDisplayTheme;
  }
}

function settingChange(field: SettingsField, value: unknown): (current: Settings) => Settings {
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
    case themeField: {
      const parsed = displayThemeSchema.safeParse(value);
      if (!parsed.success) throw new SettingsToolError("invalid_setting", "Choose dark or light for the display theme.");
      return current => ({ ...current, display: { ...current.display, theme: parsed.data } });
    }
  }
}

export function registerSettingsTools(
  mcp: McpServer, path: string, grant: SettingsGrant, reply: (operation: SettingOperation) => Promise<CallToolResult>, authorize: () => void,
): void {
  if (grant.read.length) {
    mcp.registerTool("read_setting", {
      description: `Read an operator-granted presentation setting. Readable fields for this principal are ${grant.read.join(", ")}.`,
      inputSchema: z.strictObject({ field: settingsField }),
      annotations: { readOnlyHint: true },
    }, ({ field }) => reply(async () => {
      if (!grant.read.includes(field)) throw new SettingsToolError("forbidden", "This principal cannot read that setting.");
      return { field, value: readValue(await readSettings(path), field), writable: grant.write.includes(field) };
    }));
  }

  if (grant.write.length) {
    mcp.registerTool("update_setting", {
      description: `Save an operator-granted presentation setting. Writable fields for this principal are ${grant.write.join(", ")}.`,
      inputSchema: z.strictObject({
        field: settingsField,
        value: z.union([cardsValue, metricsValue, displayThemeSchema])
          .describe("Boolean for automatic cards, a list of supported metric names, or dark or light for the display theme."),
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    }, ({ field, value }) => reply(async () => {
      if (!grant.write.includes(field)) throw new SettingsToolError("forbidden", "This principal cannot change that setting.");
      const saved = await updateSettings(path, settingChange(field, value), authorize);
      return { field, value: readValue(saved, field), writable: true };
    }));
  }
}
