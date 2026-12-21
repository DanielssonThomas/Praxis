import { HermesRuntimeError, type HermesRuntime } from "@praxis/hermes-runtime";

type Selection = { runtime: HermesRuntime; profile: string };
type Probe = "connected" | "capabilities" | "probe" | "unverified";

async function probe(runtime: HermesRuntime, current: () => Promise<boolean>): Promise<Probe> {
  // Leave time in the native two-second status budget for the ownership observation.
  const deadline = performance.now() + 1_300;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const signal = AbortSignal.timeout(Math.min(remaining, 850));
    try {
      const { submission, inspection } = await runtime.capabilities(signal);
      return submission.available && inspection.available ? "connected" : "capabilities";
    } catch (error) {
      // Only a dropped or timed-out GET may be repeated. Never replay a native refusal.
      const unavailable = error instanceof HermesRuntimeError && error.code === "unavailable";
      // Fetch rejects an interrupted body with TypeError. A complete malformed JSON
      // response is a SyntaxError, and a schema mismatch has no transport cause.
      const droppedBody = error instanceof HermesRuntimeError && error.code === "invalid_response"
        && error.cause instanceof TypeError;
      if (!signal.aborted && !(unavailable && error.cause) && !droppedBody) {
        return unavailable ? "probe" : "capabilities";
      }
      if (attempt === 0 && !await current()) return "unverified";
    }
  }
  return "probe";
}

export async function managerReadiness(
  select: () => Promise<Selection | undefined>, credential: (() => string) | undefined,
  ownerReady: () => Promise<boolean | undefined>,
): Promise<Probe | "unconfigured"> {
  const selected = await select();
  if (!selected) return "unconfigured";
  try {
    const original = credential?.();
    const current = async () => (await select())?.profile === selected.profile && original === credential?.();
    const result = await probe(selected.runtime, current);
    // Refresh ownership even on gateway failure. An earlier listener observation may now be stale.
    const ready = await ownerReady();
    if ((await select())?.profile !== selected.profile) return "unconfigured";
    if (ready === false || original !== credential?.()) return "unverified";
    return result;
  } catch {
    return "unverified";
  }
}
