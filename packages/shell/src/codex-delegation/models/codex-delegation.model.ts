import type { WorkerAssignment, WorkerObservation } from "@praxis/contracts";
import type { resolveCodexEnrollment } from "../config.js";

export type ResolvedEnrollment = Awaited<ReturnType<typeof resolveCodexEnrollment>>;

export interface CodexRegistration {
  assignment: WorkerAssignment;
  observation: WorkerObservation;
}
