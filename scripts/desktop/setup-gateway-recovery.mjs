// A failed probe is not evidence that the listener has stopped. Only a refused
// connection followed by native ownership checks under the setup lock can start one.
export function gatewayRecovery({ probe, exclusive, authorize, start, wait }) {
  let checking;
  let attempted = false;
  let reason;
  function observedReady() {
    attempted = false;
    reason = undefined;
  }
  async function check() {
    try {
      const current = await probe();
      if (current === "ready") {
        observedReady();
        return true;
      }
      if (current !== "absent" || attempted) {
        reason = attempted ? "reopen" : "unverified";
        return false;
      }
      reason = undefined;
      const result = await exclusive(async () => {
        if (await probe() !== "absent" || !await authorize() || await probe() !== "absent") return false;
        // A missing startup receipt must not trigger another launch each time we check.
        attempted = true;
        await start();
        return await wait();
      });
      if (result === true) {
        reason = undefined;
        return true;
      }
    } catch { /* Do not project runtime, process or credential details into health. */ }
    reason = attempted ? "reopen" : "unverified";
    return false;
  }
  return {
    check() {
      checking ??= check().finally(() => { checking = undefined; });
      return checking;
    },
    observedReady,
    recovery: () => reason,
  };
}

// A verified transfer makes the Worker responsible for taking the native dispatcher
// lock first. Do not silently let the Manager take over when that Worker is missing.
export async function checkGateways(manager, worker, dedicated) {
  if (dedicated) return Boolean(worker && await worker.check() && await manager.check());
  return await manager.check() && (!worker || await worker.check());
}
