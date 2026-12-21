import type { ActivityCard } from "../../../app/native/desktop-bridge.service";
import type { OperationSeverity, OperationStatus } from "./models/operation-card.model";

export const activityLabels = {
  processing: "Processing",
  attention: "Needs attention",
  resolved: "Decision resolved",
  denied: "Denied",
  expired: "Expired",
  invalidated: "Invalidated",
  refused: "Refused",
  uncertain: "Execution unverified",
  escalated: "Needs human review",
};

const actionNames: Record<string, string> = {
  "session.stop": "Stop worker",
  "session.inspect": "Inspect worker",
  "management.review": "Review background management",
  "task.delegate": "Delegate task",
  "task.resume": "Resume prepared worker",
  "task.archive": "Archive original ticket",
  "task.stop": "Stop prepared worker",
  "task.message": "Message prepared worker",
};

function delegationTarget(card: ActivityCard): string | undefined {
  if (card.scope) return card.delegationRuntime === "hermes" ? "Hermes" : undefined;
  if (card.delegationRuntime === "codex") return "Codex";
  if (card.delegationRuntime === "hermes") return "Hermes";
  return;
}

export function activityActionLabel(kind: string, card?: ActivityCard): string {
  if (kind === "task.delegate" && card) {
    const target = delegationTarget(card);
    return target ? "Delegate task to " + target : "Delegate task (worker unconfirmed)";
  }
  return actionNames[kind] ?? kind;
}

export function activityDetail(card: ActivityCard): string {
  const { action, phase, scope } = card;
  if (action.kind === "task.delegate" && scope?.attemptDetail) {
    const receipt = phase.state === "resolved" ? " Original dispatch was " + phase.native.status.replaceAll("_", " ") + "." : "";
    return scope.attemptDetail + receipt;
  }
  if (phase.state === "resolved") {
    const status = phase.native.status.replaceAll("_", " ");
    if (action.kind === "task.resume") return "Hermes released the original card for its dispatcher.";
    if (action.kind === "task.archive") return "Hermes archived the exact reviewed ticket and run.";
    if (action.kind === "task.delegate") return `${delegationTarget(card) ?? "The worker"} reported the run as ${status}.`;
    return phase.native.status === "stopping"
      ? "Stop requested. Hermes has yet to report a settled stop."
      : `Hermes reported the run as ${status}.`;
  }
  return "reason" in phase ? phase.reason : "";
}

const severity: Record<ActivityCard["phase"]["state"], OperationSeverity> = {
  processing: "information", attention: "warning", resolved: "success",
  denied: "information", expired: "warning", invalidated: "warning",
  refused: "error", uncertain: "warning", escalated: "warning",
};

const next: Partial<Record<ActivityCard["phase"]["state"], string>> = {
  processing: "Inspect for the latest status.",
  attention: "Review the exact request before deciding.",
  expired: "Request a new approval.",
  invalidated: "Review the current scope before requesting approval again.",
  refused: "Review the reason before trying again.",
  uncertain: "Inspect the affected work before retrying.",
  escalated: "Review the request in Activity.",
};

export function activityOperation(card: ActivityCard): OperationStatus {
  const { state } = card.phase;
  if (card.action.kind === "task.delegate" && card.scope?.attemptDetail) {
    const beforeDispatch = state === "uncertain" && card.scope.workerNotSubmitted === true;
    return { label: beforeDispatch ? "No worker started" : state === "resolved" ? "Worker needs attention" : activityLabels[state],
      severity: state === "processing" ? "information" : "warning", detail: activityDetail(card) };
  }
  if (card.action.kind === "task.stop" && state === "resolved" && card.phase.native.status === "stopped") {
    return { label: "Exit confirmed", severity: "success", detail: "Review the retained checkout before starting another run." };
  }
  if (card.action.kind === "task.stop" && state === "resolved" && card.phase.native.status === "stopping") {
    return { label: "Stop requested", severity: "information", detail: "Waiting for Hermes to confirm the exact worker exited." };
  }
  if (card.action.kind === "task.resume" && state === "resolved" && card.phase.native.status === "queued" &&
      card.resumeReview?.acknowledgedRunId) {
    return { label: "Worker acknowledged", severity: "success",
      detail: `Successor run ${card.resumeReview.acknowledgedRunId} acknowledged the reviewed answer.` };
  }
  if (card.action.kind === "task.message" && state === "resolved" && card.phase.native.status === "queued") {
    const acknowledgedRun = card.questionReview?.acknowledgedRunId ?? card.heldTicket?.messageReview?.acknowledgedRunId;
    if (acknowledgedRun) {
      return { label: "Worker acknowledged", severity: "success", detail: `Worker run ${acknowledgedRun} acknowledged the reviewed answer.` };
    }
    return { label: "Message queued", severity: "information", detail: "Hermes recorded the note. Worker delivery is unverified." };
  }
  return {
    label: activityLabels[state],
    severity: severity[state],
    detail: activityDetail(card),
    nextAction: state === "attention" && card.action.kind === "task.delegate" && !delegationTarget(card)
      ? "Confirm which worker will receive this task before approving." : next[state],
  };
}
