import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const action = process.argv[2];

if (action === "start") {
  const { HOST, PORT } = process.env;
  assert.equal(HOST, "127.0.0.1", "Praxis must supply the owned loopback host");
  assert.match(PORT ?? "", /^\d{1,5}$/);
  assert.ok(Number(PORT) >= 1024 && Number(PORT) <= 65535, "Praxis must supply the owned port");
  const angular = fileURLToPath(new URL("../node_modules/@angular/cli/bin/ng.js", import.meta.url));
  const result = spawnSync(process.execPath, [angular, "serve", "--host", HOST, "--port", PORT,
    "--watch=false", "--prebundle=false"], {
    cwd: fileURLToPath(new URL("../apps/desktop/", import.meta.url)),
    env: { ...process.env, CI: "true" },
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else if (action === "verify") {
  const { chromium } = await import("playwright");
  const { PRAXIS_APPLICATION_URL, PRAXIS_BROWSER_PROFILE, PRAXIS_BROWSER_REPORTS } = process.env;
  const base = new URL(PRAXIS_APPLICATION_URL ?? "");
  assert.equal(base.href, `http://127.0.0.1:${base.port}/`, "Praxis must supply the owned application URL");
  assert.ok(PRAXIS_BROWSER_PROFILE && PRAXIS_BROWSER_REPORTS, "Praxis must supply isolated verification paths");
  let executablePath;
  if (process.platform === "win32") {
    const drive = process.env.SystemDrive;
    assert.match(drive ?? "", /^[a-z]:$/i, "Windows must supply the system drive");
    executablePath = ["Program Files (x86)", "Program Files"].map((directory) =>
      join(drive + "\\", directory, "Microsoft", "Edge", "Application", "msedge.exe")).find(existsSync);
    assert.ok(executablePath, "Install Microsoft Edge to verify the Windows Praxis browser surface");
  }
  const context = await chromium.launchPersistentContext(PRAXIS_BROWSER_PROFILE, { headless: true, executablePath });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    const response = await page.goto(base.href, { timeout: 15_000 });
    assert.equal(response?.status(), 200);
    await page.getByRole("heading", { name: "Setup", exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await page.title(), "Setup — Praxis");
    await page.getByRole("heading", { name: "Check the local Praxis host" }).waitFor({ timeout: 5_000 });
    await page.screenshot({ path: join(PRAXIS_BROWSER_REPORTS, "praxis-workstation.png"), timeout: 5_000 });
  } finally {
    await context.close();
  }
} else {
  throw new Error("Choose start or verify for the owned Praxis application.");
}
