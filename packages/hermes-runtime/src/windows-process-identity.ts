import { execFileSync } from "node:child_process";
import { join } from "node:path";

function birthDelta(pid: number, fingerprint: string, denied: boolean): bigint | undefined {
  const match = /^\|([1-9]\d{0,14})$/.exec(fingerprint);
  if (!match || !process.env.SystemRoot || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return;
  try {
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // Query only local creation metadata when opening the process was denied.
    const lookup = denied
      ? `$rows=@(Get-CimInstance -ClassName Win32_Process -Property ProcessId,CreationDate -Filter 'ProcessId=${pid}'); ` +
        `if ($rows.Count -ne 1 -or $rows[0].ProcessId -ne ${pid}) { exit 1 }; $born=$rows[0].CreationDate; ` +
        "if ($born -isnot [datetime] -or [TimeZoneInfo]::Local.IsAmbiguousTime($born) -or [TimeZoneInfo]::Local.IsInvalidTime($born)) { exit 1 }; "
      : `$born=(Get-Process -Id ${pid} -ErrorAction Stop).StartTime; `;
    const script = "$ErrorActionPreference='Stop'; " + lookup +
      "[Math]::Round(($born.ToUniversalTime().Ticks - 621355968000000000) / 100000)";
    const result = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 1500, maxBuffer: 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[1-9]\d{0,14}$/.test(result)) return BigInt(result) - BigInt(match[1]);
  } catch { /* Missing or uncertain identity never proves exit. */ }
}

export function differentWindowsProcessBirth(pid: number, fingerprint: string): boolean {
  const delta = birthDelta(pid, fingerprint, false);
  // Avoid claiming a different birth at a rounding boundary between independent APIs.
  return delta !== undefined && (delta > 1n || delta < -1n);
}

export function deniedWindowsProcessReused(pid: number, fingerprint: string): boolean {
  const delta = birthDelta(pid, fingerprint, true);
  return delta !== undefined && delta > 1n;
}
