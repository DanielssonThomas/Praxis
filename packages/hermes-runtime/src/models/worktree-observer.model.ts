export type NativeWorktreeScope = { key: string; path: string; assignee: string; taskId?: string; adoption?: {
  operation: string; digest: string; approval: string; card: string; intakeKey: string; branch: string;
} };

export type NativeRecovery = { boardPath: string; title: string; body: string; reason: string;
  blockKind: "needs_input" | "transient"; maxRetries: 1 | null };

export type NativeBlockedQuestion = NativeRecovery & { claim: string } & (
  { questionId: string; checkpoint?: never; blockLoop?: never } |
  { questionId?: never; checkpoint: string; blockLoop?: never } |
  { questionId: string; checkpoint?: never; blockLoop: true; previousRun?: number; blockRecurrences: number }
);
