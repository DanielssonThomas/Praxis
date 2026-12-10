import type { WorkspaceId } from "@praxis/contracts";

export type Scope = { workspaceId: WorkspaceId; binding: string };

export type ObservationStatus = "never_observed" | "stale" | "unavailable" | "observed";

export type Row = { binding: string; captured_ms: number; checks: string };
