import type { TicketForecast } from '@praxis/contracts';
import type { PlanResourceScope } from '@praxis/state';

/** IDs are stable keys, not labels. Use board:cardId for native tickets. */
export interface PlanTicket {
  id: string; repo: string; priority: number; deadline?: number;
  approved: boolean; requires: readonly string[]; dependencies: readonly string[];
  /** Unlike ordinary finish dependencies, these require observed integration evidence. */
  integrationGates?: readonly string[];
  scope?: PlanResourceScope;
  forecast?: { ranges: TicketForecast['ranges']; cost:
    Exclude<TicketForecast['cost'], { kind: 'priced' }> |
    Pick<Extract<TicketForecast['cost'], { kind: 'priced' }>, 'kind' | 'currency' | 'range'> };
}

export interface PlanWorker { id: string; capabilities: readonly string[]; available: number }

export interface DayInput {
  /** Minutes on one caller-resolved local working day; one worker is one lane. */
  now: number; open: number; close: number; workers: readonly PlanWorker[]; tickets: readonly PlanTicket[];
  /** Already verified tickets, external to today's candidate set. */
  verified: readonly string[]; budget: { currency: string; remaining: number };
}

export type ReasonCode = 'ready' | 'working-hours' | 'capacity' | 'capability' | 'approval' | 'dependency' |
  'cycle' | 'integration' | 'missing-scope' | 'missing-duration' | 'unpriced' | 'budget' | 'path' |
  'contract-verification' | 'lockfile' | 'migration' | 'exclusive-test';

export interface Reason { code: ReasonCode; resource?: string; blocker?: string }

export interface PlanRow {
  ticketId: string; repo: string; workerId: string | null; earliestStart: number | null; finish: number | null;
  finishBasis: 'elapsedMinutes.high' | 'activeMinutes.high' | null; reason: Reason;
}
