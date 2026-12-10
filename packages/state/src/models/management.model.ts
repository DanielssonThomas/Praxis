import type { SQLOutputValue } from "node:sqlite";
import type { Event, RuntimeOutput, Session, Task, Usage } from "@praxis/contracts";
import type { ManagementWork } from "../management.js";

export type State = "queued" | "active" | "completed" | "escalated" | "held";

export interface ManagementEntry {
  work: ManagementWork;
  session: Session;
  state: State;
  attempt: number;
  failures: number;
  startedAt: number;
  runId?: string;
  result?: RuntimeOutput;
}

export interface ManagementClaim extends ManagementEntry {
  claim: string;
}

export interface Update {
  state: State;
  availableAt: number;
  failures?: number;
  runId?: string;
  result?: RuntimeOutput;
  events?: readonly Event[];
  usage?: Usage;
}

export type Row = Record<string, SQLOutputValue>;

export interface Journal {
  transaction<T>(write: () => T): T;
  getTask(id: string): Task | undefined;
  getSession(id: string): Session | undefined;
  recordSession(session: Session): unknown;
  recordUsage(usage: Usage): unknown;
  appendEvent(event: Event): unknown;
}
