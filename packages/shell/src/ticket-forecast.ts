import {
  forecastDimensionsSchema, forecastIdentitySchema, forecastPricingSchema, forecastRangesSchema, forecastSampleSchema,
} from "@praxis/contracts";
import type { ForecastDimensions, ForecastIdentity, ForecastPricing, ForecastRanges, ForecastSample, TicketForecast } from "@praxis/contracts";
import type { TicketForecasts } from "@praxis/state";

export interface ForecastRequest {
  identity: ForecastIdentity;
  dimensions: ForecastDimensions;
  samples: ForecastSample[];
  basis: string;
  /** Caller-supplied baseline is required if no complete comparable exists. */
  baseline?: ForecastRanges;
  pricing?: ForecastPricing;
}

/** Stable service API. Inputs are supplied by the caller; no provider rates are inferred. */
export class TicketForecastService {
  constructor(private readonly forecasts: TicketForecasts) {}

  revise(input: ForecastRequest, observedRevision?: TicketForecast): TicketForecast {
    const identity = forecastIdentitySchema.parse(input.identity);
    const dimensions = forecastDimensionsSchema.parse(input.dimensions);
    const samples = input.samples.map((sample) => forecastSampleSchema.parse(sample)).filter((sample) =>
      sample.repository === dimensions.repository && sample.ticketClass === dimensions.ticketClass &&
      sample.executor === dimensions.executor && sample.model === dimensions.model);
    const basis = input.basis.trim();
    if (!basis) throw new Error("A forecast basis is required");
    const range = (field: "activeMinutes" | "elapsedMinutes" | "inputTokens" | "outputTokens") => {
      const values = samples.map((sample) => sample[field]).filter((value): value is number => value !== undefined);
      if (!values.length) return undefined;
      const low = Math.min(...values), high = Math.max(...values);
      // Small samples are not a precise point forecast.
      return values.length < 3 ? { low: Math.floor(low * 0.5), high: Math.ceil(high * 1.5) } : { low, high };
    };
    const baseline = input.baseline === undefined ? undefined : forecastRangesSchema.parse(input.baseline);
    if (!samples.length && !baseline) throw new Error("A baseline is required without comparable history");
    const rawRanges = {
      activeMinutes: range("activeMinutes") ?? baseline?.activeMinutes,
      elapsedMinutes: range("elapsedMinutes") ?? baseline?.elapsedMinutes,
      inputTokens: range("inputTokens") ?? baseline?.inputTokens,
      outputTokens: range("outputTokens") ?? baseline?.outputTokens,
    };
    const ranges = forecastRangesSchema.parse(Object.fromEntries(Object.entries(rawRanges).filter(([, value]) => value !== undefined)));
    const pricing = forecastPricingSchema.parse(input.pricing ?? { kind: "unknown_rate" });
    let cost: TicketForecast["cost"];
    if (pricing.kind === "tariff") {
      const tariff = pricing.tariff;
      if (tariff.executor !== dimensions.executor || tariff.model !== dimensions.model) throw new Error("Tariff is not applicable");
      if (!ranges.inputTokens || !ranges.outputTokens) cost = { kind: "missing_usage", tariff };
      else cost = { kind: "priced", currency: tariff.currency, tariff, range: {
        low: (ranges.inputTokens.low * tariff.inputPerMillion + ranges.outputTokens.low * tariff.outputPerMillion) / 1_000_000,
        high: (ranges.inputTokens.high * tariff.inputPerMillion + ranges.outputTokens.high * tariff.outputPerMillion) / 1_000_000,
      } };
    } else cost = pricing;
    const draft = { schemaVersion: 1 as const, identity, dimensions, createdAt: new Date().toISOString(), ranges,
      confidence: (["activeMinutes", "elapsedMinutes", "inputTokens", "outputTokens"] as const)
        .some((key) => samples.filter((sample) => sample[key] !== undefined).length < 3)
        ? "provisional" as const : samples.length < 6 ? "low" as const : "medium" as const,
      basis, comparableCount: samples.length, cost,
      ...(observedRevision?.dimensionBasis && {dimensionBasis:observedRevision.dimensionBasis}) };
    if (observedRevision && observedRevision.basis === basis && observedRevision.comparableCount === samples.length
        && observedRevision.confidence === draft.confidence && JSON.stringify(observedRevision.ranges) === JSON.stringify(ranges)
        && JSON.stringify(observedRevision.cost) === JSON.stringify(cost)) return observedRevision;
    return this.forecasts.appendRevision(draft, observedRevision?.revision);
  }

  history(identity: ForecastIdentity): TicketForecast[] { return this.forecasts.history(identity); }
}
