import { z } from "zod";

/** A card is scoped by its native board as well as its native Hermes ID. */
export const forecastIdentitySchema = z.strictObject({
  board: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  cardId: z.string().regex(/^t_[0-9a-f]{8,64}$/),
});
export const forecastDimensionsSchema = z.strictObject({
  repository: z.string().trim().min(1), ticketClass: z.string().trim().min(1),
  executor: z.string().trim().min(1), model: z.string().trim().min(1),
});
const amount = z.number().finite().nonnegative();
export const forecastRangeSchema = z.strictObject({ low: amount, high: amount })
  .refine(({ low, high }) => low <= high, "Range must be ordered");
const counts = { activeMinutes: amount.optional(), elapsedMinutes: amount.optional(), inputTokens: z.int().nonnegative().optional(), outputTokens: z.int().nonnegative().optional() };
export const forecastSampleSchema = forecastDimensionsSchema.extend(counts)
  .refine(({ activeMinutes, elapsedMinutes }) => activeMinutes === undefined || elapsedMinutes === undefined || elapsedMinutes >= activeMinutes, "Elapsed includes active time")
  .refine((sample) => Object.keys(counts).some((key) => sample[key as keyof typeof counts] !== undefined), "A sample must include a measurement");
export const forecastRangesSchema = z.strictObject({
  activeMinutes: forecastRangeSchema.optional(), elapsedMinutes: forecastRangeSchema.optional(),
  inputTokens: forecastRangeSchema.optional(), outputTokens: forecastRangeSchema.optional(),
});
const operatorTokenRange = z.strictObject({ low: z.int().nonnegative(), high: z.int().nonnegative() })
  .refine(({ low, high }) => low <= high, "Range must be ordered");
const operatorMinutesAndTokens = forecastRangesSchema.extend({
  activeMinutes: forecastRangeSchema, elapsedMinutes: forecastRangeSchema,
  inputTokens: operatorTokenRange.optional(), outputTokens: operatorTokenRange.optional(),
}).refine(({ activeMinutes, elapsedMinutes }) => elapsedMinutes.low >= activeMinutes.low &&
  elapsedMinutes.high >= activeMinutes.high, "Elapsed includes active time");
const operatorForecastIdentity = z.strictObject({ workspaceId: z.string().min(1).max(128), requestId: z.uuid() });
export const operatorForecastEditSchema = forecastIdentitySchema.extend({
  ...operatorForecastIdentity.shape, expectedRevision: z.int().positive(), ranges: operatorMinutesAndTokens,
  basis: z.string().trim().min(1).max(500),
});
export type OperatorForecastEdit = z.infer<typeof operatorForecastEditSchema>;

export const forecastTariffSchema = z.strictObject({
  executor: z.string().trim().min(1), model: z.string().trim().min(1), currency: z.string().regex(/^[A-Z]{3}$/),
  inputPerMillion: amount, outputPerMillion: amount,
});
export const forecastPricingSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unknown_rate") }),
  z.strictObject({ kind: z.literal("subscription") }),
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("tariff"), tariff: forecastTariffSchema }),
]);
export const forecastCostSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unknown_rate") }),
  z.strictObject({ kind: z.literal("subscription") }),
  z.strictObject({ kind: z.literal("local") }),
  z.strictObject({ kind: z.literal("missing_usage"), tariff: forecastTariffSchema }),
  z.strictObject({ kind: z.literal("priced"), currency: z.string().regex(/^[A-Z]{3}$/), range: forecastRangeSchema, tariff: forecastTariffSchema }),
]);
export const ticketForecastDraftSchema = z.strictObject({
  schemaVersion: z.literal(1), identity: forecastIdentitySchema, dimensions: forecastDimensionsSchema.nullable(),
  createdAt: z.iso.datetime(), ranges: forecastRangesSchema,
  dimensionBasis: z.enum(['workspace_profile','managed_delegation']).optional(),
  confidence: z.enum(["provisional", "low", "medium", "high"]),
  basis: z.string().trim().min(1), comparableCount: z.int().nonnegative(), cost: forecastCostSchema,
  operatorEdit: operatorForecastIdentity.optional(),
});
export const ticketForecastSchema = ticketForecastDraftSchema.extend({ revision: z.int().positive() });
export type ForecastIdentity = z.infer<typeof forecastIdentitySchema>;
export type ForecastDimensions = z.infer<typeof forecastDimensionsSchema>;
export type ForecastSample = z.infer<typeof forecastSampleSchema>;
export type ForecastRanges = z.infer<typeof forecastRangesSchema>;
export type ForecastPricing = z.infer<typeof forecastPricingSchema>;
export type TicketForecastDraft = z.infer<typeof ticketForecastDraftSchema>;
export type TicketForecast = z.infer<typeof ticketForecastSchema>;
