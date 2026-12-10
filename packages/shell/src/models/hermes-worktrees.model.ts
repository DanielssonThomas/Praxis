import type { TaskDelegation } from "@praxis/approvals";
import type { HermesKanban } from "@praxis/kanban";
import type { OperationalStore } from "@praxis/state";
import type { HeldJiraAdmission } from "@praxis/state";

export type Request = Parameters<TaskDelegation["preview"]>[0];

export type Allocation = Parameters<OperationalStore["workerWorktrees"]["reserve"]>[0];

export type Stored = NonNullable<ReturnType<OperationalStore["workerWorktrees"]["find"]>>;

export type NativeEvidence = Awaited<ReturnType<HermesKanban["observePreparedWorktree"]>>;

export type HeldJiraBinding = HeldJiraAdmission["held"] & Pick<HeldJiraAdmission, "boardIdentity"> &
  Pick<HeldJiraAdmission["scope"], "site" | "issueId" | "cardId">;

export type HeldJiraAdmissionResult = { receipt: HeldJiraAdmission } | { refusal: string };

export type ReadHeldJiraAdmission = (binding: HeldJiraBinding, expected?: HeldJiraAdmission) => Promise<HeldJiraAdmissionResult>;

export type InteractivePreview = {
  id: string; run: string; controller: AbortController;
  ready: Promise<string | undefined>; done: Promise<boolean>;
};
