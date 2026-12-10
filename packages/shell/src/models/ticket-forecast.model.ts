import type { ForecastDimensions, ForecastIdentity, ForecastPricing, ForecastRanges, ForecastSample } from "@praxis/contracts";

export interface ForecastRequest {
  identity: ForecastIdentity;
  dimensions: ForecastDimensions;
  samples: ForecastSample[];
  basis: string;
  /** Caller-supplied baseline is required if no complete comparable exists. */
  baseline?: ForecastRanges;
  pricing?: ForecastPricing;
}
