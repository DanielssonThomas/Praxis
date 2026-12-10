import type { RelocationStatus } from "@praxis/contracts";

export type PlanRow = {
  id: string;
  digest: string;
  details: string;
  status: RelocationStatus;
  message: string | null;
  owner_pid: number | null;
  owner_token: string | null;
  child_pid: number | null;
  source_key: string;
  destination_key: string;
};
