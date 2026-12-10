import { investigationContext } from "@praxis/contracts";
import type { ZodType } from "zod";

export class InvestigationRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function investigationInput<T>(schema: ZodType<T>, value: unknown, provider: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new InvestigationRequestError(400, "invalid_input", `Review the ${provider} resource and allowed operation.`);
  }
  return parsed.data;
}

export function verifyContext(requested: string): void {
  if (requested !== investigationContext.id) {
    throw new InvestigationRequestError(409, "context_changed", "The processing context changed. Review the on-device approval.");
  }
}
