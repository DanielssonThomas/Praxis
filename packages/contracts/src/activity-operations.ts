import { z } from "zod";

// Closed vocabularies: Activity retains diagnostics, never raw provider output or paths.
export const activityObservationFields = {
  attempt: z.int().positive(),
  kind: z.enum(["start", "progress", "success", "warning", "failure", "decision", "recovery"]),
  stage: z.enum(["preparation", "discovery", "ticket_intake", "approval", "dispatch", "background_work", "verification"]),
  occurredAt: z.iso.datetime(),
  changedState: z.enum(["queued", "running", "blocked", "unchanged", "completed"]),
  impact: z.enum(["informational", "work_delayed", "work_blocked", "work_resumed", "result_available"]),
  nextAction: z.enum(["wait", "inspect", "retry", "approve", "none"]),
  // z.object strips unrecognized detail keys before persistence.
  details: z.object({
    reason: z.enum(["unavailable", "timeout", "invalid_input", "access_denied", "cancelled", "conflict"]).optional(),
    exitCode: z.int().min(-2147483648).max(2147483647).optional(),
  }).optional(),
};
