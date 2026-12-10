import type { Chart } from "chart.js";

export type ChartConstructor = typeof Chart;

export type ReportChart = Chart<"line", (number | null)[], string>;
