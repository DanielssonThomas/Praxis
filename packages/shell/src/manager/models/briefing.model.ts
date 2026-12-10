import type { WorkspaceId, WorkspaceStatus } from "@praxis/contracts";
import type { previewDailyDispatch } from "../../daily-plan/dispatch.js";
import type { DailyDispatchDraft } from "../../daily-plan/models/dispatch.model.js";
import type { BriefingActivityScope } from "./conversation.model.js";
import type { CommitDailyPlanReview } from "./delegation.model.js";

export type Preview = NonNullable<ReturnType<typeof previewDailyDispatch>>;

export type Scope = BriefingActivityScope & {
  repositoryCount: number;
  initialization: WorkspaceStatus;
  managerGrant?: string | null;
  verify(): void;
};

export type ManagerBriefingDependencies = {
  scope(): Promise<Scope | undefined>;
  preview(): Promise<Preview | undefined>;
  review?: {
    managerGrant(): string | null | undefined;
    existing(workspaceId: WorkspaceId, submissionId: string, previewId: string): Promise<{ requestId: string } | undefined>;
    request(draft: DailyDispatchDraft, submissionId: string, verify: () => void, commit: CommitDailyPlanReview):
      Promise<{ requestId: string }>;
  };
};
