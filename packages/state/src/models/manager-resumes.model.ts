import type { EventId, SessionId, TaskId, WorkspaceId } from "@praxis/contracts";

export type ResumeScope = {
  board: string; card: string; prior: number; title: string; body: string;
  receiver: string; checkout: string; checkoutIdentity: string; reason: string; guidance: string;
  blockKind?: "needs_input" | "transient";
  maxRetries?: 1 | null;
  priorClaim?: string; questionId?: EventId; replyId?: EventId; answer?: string; checkpoint?: string;
  blockLoop?: true; checkpointRun?: number; blockRecurrences?: number;
};

export type ManagerResume = {
  requestId: EventId; originalRequestId: EventId; workerId: string; workspaceId: WorkspaceId;
  taskId: TaskId; sessionId: SessionId;
  jira?: { site: string; cloudId: string; issueId: string; project: string };
  scopeDigest: string;
  recoverySource: string;
  questionText?: string;
  localBlockingAnswer?: true;
  reviewerGuidance?: string;
  recoveryBinding?: string;
  recoveryBoard?: { device: string; file: string };
  admission: { operation: string; digest: string; scope: ResumeScope };
};

export type Phase = "requested" | "admitted" | "released" | "refused";

export type Row = { payload: string; phase: Phase };
