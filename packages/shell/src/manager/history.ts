import type { Session } from "@praxis/contracts";
import { HermesRuntimeError, type HermesRuntime } from "@praxis/hermes-runtime";

const historyBudgetMs = 10_000;
const firstReadMs = 6_500;

export class ManagerHistoryChanged extends Error {}

const connectionErrors = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
]);

function interrupted(error: unknown) {
  if (!(error instanceof HermesRuntimeError) ||
      (error.code !== "unavailable" && error.code !== "invalid_response")) return false;
  const cause = error.cause;
  if (cause instanceof DOMException) return cause.name === "TimeoutError" || cause.name === "AbortError";
  // A refused redirect and an invalid compressed response are also TypeErrors.
  if (!(cause instanceof TypeError) || !(cause.cause instanceof Error) || !("code" in cause.cause)) return false;
  return connectionErrors.has(String(cause.cause.code));
}

export async function readManagerHistory(
  runtime: HermesRuntime, session: Session, present: (text: string) => string, verify: (retry: boolean) => void,
) {
  const deadline = performance.now() + historyBudgetMs;
  const first = AbortSignal.timeout(firstReadMs);
  try {
    return await runtime.readTurnHistory(session, present, first);
  } catch (error) {
    if (!interrupted(error)) throw error;
    verify(true);
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw error;
    return runtime.readTurnHistory(session, present, AbortSignal.timeout(remaining));
  }
}

export function managerHistoryError(error: unknown) {
  if (error instanceof ManagerHistoryChanged) {
    return { status: 409, message: "The Manager connection or conversation changed. Reopen Manager to read the current history." };
  }
  if (error instanceof HermesRuntimeError) {
    if (error.code === "unauthorized") {
      return { status: 503, message: "Manager history access was refused. Check the Manager connection in System health." };
    }
    if (error.code === "assignment_mismatch" || (error.code === "invalid_response" && !interrupted(error))) {
      return { status: 503, message: "Praxis could not verify the Manager history. Check the named Manager in System health." };
    }
  }
  return { status: 503, message: "Manager history is unavailable. Reconnect to Praxis and reopen Manager without resending your last message." };
}
