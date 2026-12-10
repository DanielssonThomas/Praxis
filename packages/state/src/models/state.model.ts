import type { Event, Session, Task, Usage } from "@praxis/contracts";

export type StoredRecord = Task | Session | Event | Usage;

export type WriteResult = "inserted" | "duplicate";

export type StoreErrorCode =
  | "invalid_record"
  | "identity_conflict"
  | "policy_limit"
  | "policy_stale"
  | "missing_reference"
  | "unsupported_version"
  | "storage_failure";
