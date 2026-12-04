export type OperationSeverity = "information" | "success" | "warning" | "error";

export type OperationStatus = {
  label: string;
  severity: OperationSeverity;
  detail?: string;
  nextAction?: string;
};
