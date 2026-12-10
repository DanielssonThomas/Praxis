import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const action = process.argv[2];

if (action === "start") {
  const { HOST, PORT } = process.env;
  assert.equal(HOST, "127.0.0.1", "Praxis must supply the owned loopback host");
  assert.match(PORT ?? "", /^\d{1,5}$/);
  assert.ok(Number(PORT) >= 1024 && Number(PORT) <= 65535, "Praxis must supply the owned port");
  const angular = fileURLToPath(new URL("../../node_modules/@angular/cli/bin/ng.js", import.meta.url));
  const result = spawnSync(process.execPath, [angular, "serve", "--host", HOST, "--port", PORT,
    "--watch=false", "--prebundle=false"], {
    cwd: fileURLToPath(new URL("../../apps/desktop/", import.meta.url)),
    env: { ...process.env, CI: "true" },
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else if (action === "verify") {
  const { chromium } = await import("playwright");
  const { PRAXIS_APPLICATION_URL, PRAXIS_BROWSER_REPORTS } = process.env;
  const base = new URL(PRAXIS_APPLICATION_URL ?? "");
  assert.equal(base.href, `http://127.0.0.1:${base.port}/`, "Praxis must supply the owned application URL");
  assert.ok(PRAXIS_BROWSER_REPORTS, "Praxis must supply its isolated verification report path");
  let browser;
  let phase = "launch";
  try {
    browser = await chromium.launch({ headless: true, timeout: 12_000 });
    phase = "open-page";
    const page = await browser.newPage();
    phase = "verify-setup";
    const response = await page.goto(base.href, { timeout: 15_000 });
    assert.equal(response?.status(), 200);
    await page.getByRole("heading", { name: "Setup", exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(await page.title(), "Setup — Praxis");
    await page.getByRole("heading", { name: "Check the local Praxis host" }).waitFor({ timeout: 5_000 });
    phase = "save-screenshot";
    await page.screenshot({ path: join(PRAXIS_BROWSER_REPORTS, "praxis-workstation.png"), timeout: 5_000 });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n", 1)[0].slice(0, 240) : "Verification failed.";
    const processErrors = error instanceof Error ? error.message.split("\n").flatMap((line) => {
      const observed = /\[err\].*?\b(ERROR|FATAL):([a-z0-9_\\.]+):(\d+)\]/i.exec(line);
      return observed ? [observed.slice(1).join(":")] : [];
    }).slice(0, 6) : [];
    await writeFile(join(PRAXIS_BROWSER_REPORTS, "verification-error.json"), JSON.stringify({ phase, detail, processErrors }) + "\n")
      .catch(() => undefined);
    throw error;
  } finally {
    await browser?.close();
  }
} else {
  throw new Error("Choose start or verify for the owned Praxis application.");
}
