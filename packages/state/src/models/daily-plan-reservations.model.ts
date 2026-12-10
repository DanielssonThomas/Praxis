import type { ReservationRequest, planResourceScope } from "../daily-plan-reservations.js";

export type Scope = NonNullable<ReturnType<typeof planResourceScope>>;

export type ResourceReason = { code: 'contract-verification' | 'exclusive-test' | 'migration' | 'lockfile' | 'path'; resource: string };

export type Holding = { request: ReservationRequest; phase: 'reserved' | 'uncertain' };

export type WaitReason = ResourceReason['code'] | 'capacity' | 'budget' | 'identity-conflict' | 'ticket';
