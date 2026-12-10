export interface HermesTriageAdmission {
  operation: string;
  digest: string;
  scope: {
    board: string;
    card: string;
    prior: number;
    title: string;
    body: string;
    receiver: string;
    checkout: string;
    checkoutIdentity: string;
    reason: string;
    guidance: string;
    blockKind?: "needs_input" | "transient";
    maxRetries?: 1 | null;
    priorClaim?: string; questionId?: string; replyId?: string; answer?: string; checkpoint?: string;
    blockLoop?: true; checkpointRun?: number; blockRecurrences?: number;
  };
}

export interface HermesPreparedAdmission {
  operation: string;
  digest: string;
  scope: {
    approval: string; board: string; branch: string; card: string;
    checkout: string; checkoutIdentity: string; intakeKey: string; intakeDigest: string;
    preparedKey: string; receiver: string; revision: string; instructions: string;
  };
}
