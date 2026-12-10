import type { WorkspaceId } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";
import type { startRepositoryScan } from "../../repository-discovery.js";

export type Registry = OperationalStore["workspaces"];

export type ScanReport = ReturnType<ReturnType<typeof startRepositoryScan>["snapshot"]>;

export type Draft = { id: WorkspaceId; scanId: string; expires: number; report: ScanReport };
