import type { ReportDays, ReportMetric, ReportPreferences } from "@praxis/settings";

export interface ReportBucket {
  day: string;
  metrics: Record<ReportMetric, number | null>;
}

export interface ReportProjection {
  days: ReportDays;
  buckets: ReportBucket[];
}

export interface ReportResult extends ReportProjection {
  preferences: ReportPreferences;
}
