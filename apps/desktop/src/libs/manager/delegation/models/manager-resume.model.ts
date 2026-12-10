import type { ManagerDelegationView_Serialize } from "../../../../generated/desktop-ipc";

export type ManagerResumeReview = NonNullable<ManagerDelegationView_Serialize["requests"][number]["resumeReview"]>;
export type ResumeInput = {
  runId: string; guidance: string; submissionId: string;
  blockingAnswer?: { questionId: string; text: string };
};
export type ResumeTemplateContext = { $implicit: { requestId: string; review: ManagerResumeReview } };
