import type { OperationalStore } from "@praxis/state";

export type Worktrees = OperationalStore["workerWorktrees"];

export type Stored = NonNullable<ReturnType<Worktrees["find"]>>;

export type Receipt = NonNullable<NonNullable<Stored["record"]["projectReadiness"]>["application"]>;

export type Options = {
  lifecycle: Worktrees; workerId: string; capacity: number;
  authorize: () => Promise<void>; budget: (maximum: number) => number;
  progress: (receipt: Receipt) => void;
} & ({ stage: "pre_assignment"; sourceIdentity?: string; preview?: never } |
  { stage: "post_work"; sourceIdentity: string; preview?: { signal: AbortSignal; ready: (endpoint: string) => void } });
