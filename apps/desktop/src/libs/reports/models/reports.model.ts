import type { ReportMetric } from "../../../generated/desktop-ipc";

export interface ReportMetricDisplay {
  readonly metric: ReportMetric;
  readonly label: string;
  readonly digits: number;
}
