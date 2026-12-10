export type WorkerApplicationReceipt = {
  stage: "pre_assignment" | "post_work";
  status: "waiting_capacity" | "starting" | "verifying" | "passed" | "failed" | "unavailable" | "interrupted";
  detail: string;
  sourceIdentity?: string;
  inputDigest?: string;
  artifactDirectory?: string;
  verifiedPreview?: { anchor: string; sha256: string };
  endpoint?: string;
  cleanup?: "closed" | "unverified";
  durationMs?: number;
};

export type Reservation = { id: string; workerId: string; revision: number; sourceIdentity: string; inputDigest: string };

export type Closure = { path: string; nonce: string; anchor: string };

export type Lease = { id: string; ownerPid: number; helperPid: number | null; status: "active" | "releasing" | "closed" | "interrupted";
  closurePath: string | null; closureNonce: string | null; closureAnchor: string | null };
