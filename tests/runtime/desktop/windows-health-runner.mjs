import { execFile } from "node:child_process";
import { createInterface } from "node:readline";

// Cold PowerShell and UI Automation startup share one budget. Only the first
// navigation marker starts the separate clock for the simulated checks.
export function runHealthFixture(file, args, { startupMs = 30_000, navigationMs = 12_000 } = {}) {
  return new Promise((resolve, reject) => {
    let phase = "PowerShell startup";
    let timedOut = false;
    let complete = false;
    const child = execFile(file, args, { windowsHide: true, maxBuffer: 16_384 }, error => {
      clearTimeout(timer);
      // execFile errors can include the command, local paths and raw fixture output.
      if (timedOut || error || !complete) {
        const outcome = timedOut ? "timed out" : error ? "failed" : "incomplete";
        reject(new Error(`Windows health fixture ${outcome} during ${phase}.`));
      } else {
        resolve();
      }
    });
    function stop() {
      timedOut = true;
      child.kill();
    }
    let timer = setTimeout(stop, startupMs);
    createInterface({ input: child.stdout }).on("line", line => {
      if (timedOut) return;
      if (phase === "PowerShell startup" && line === "Loading Windows health controls.") {
        phase = "UI Automation loading";
      } else if (phase === "UI Automation loading" && line === "Running Windows health controls.") {
        phase = "simulated navigation";
        clearTimeout(timer);
        timer = setTimeout(stop, navigationMs);
      } else if (phase === "simulated navigation" && line === "Installed health control checks passed.") {
        complete = true;
      }
    });
  });
}
