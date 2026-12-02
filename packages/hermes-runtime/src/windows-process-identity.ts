import { execFileSync } from "node:child_process";
import { join } from "node:path";

// A failed, denied, timed-out or malformed observation is never proof of exit.
export function differentWindowsProcessBirth(pid: number, fingerprint: string): boolean {
  const match = /^\|(\d{1,15})$/.exec(fingerprint);
  if (!match || !process.env.SystemRoot) return false;
  try {
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = `$ErrorActionPreference='Stop'; $p=Get-Process -Id ${pid} -ErrorAction Stop; ` +
      "[Math]::Round(($p.StartTime.ToUniversalTime().Ticks - 621355968000000000) / 100000)";
    const result = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 1500, maxBuffer: 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!/^\d{1,15}$/.test(result)) return false;
    // Avoid claiming a different birth at a rounding boundary between independent APIs.
    const delta = BigInt(result) - BigInt(match[1]);
    return delta > 1n || delta < -1n;
  } catch { return false; }
}
