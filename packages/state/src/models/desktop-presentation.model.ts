import type { WorkspaceId } from "@praxis/contracts";

export type Status = "pending" | "displayed" | "dismissed" | "replaced" | "expired" | "unavailable";

export type Actor = { principalId: string; tokenDigest: string };

export type Row = {
  input: string;
  principal: string;
  credential: string;
  desktop: string;
  status: Status;
  expires: number;
};

export type Lease = { desktop: string; workspace: WorkspaceId; binding: string; expires: number };
