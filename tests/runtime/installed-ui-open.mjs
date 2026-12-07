import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

export async function open(t, viewport, observation, fragment = "", options = {}) {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use an isolated Windows runner");
  const profile = await mkdtemp(join(process.env.RUNNER_TEMP, "praxis-installed-ui-"));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|PATH|ProgramFiles(?:\(x86\))?|ProgramW6432|ProgramData|COMSPEC|SystemDrive|USERNAME|USERDOMAIN|COMPUTERNAME|PROCESSOR_ARCHITECTURE)$/i.test(key)));
  const app = spawn(process.env.PRAXIS_TEST_WINDOWS_INSTALL, [], {
    cwd: dirname(process.env.PRAXIS_TEST_WINDOWS_INSTALL),
    env: { ...environment, WEBVIEW2_USER_DATA_FOLDER: profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-address=127.0.0.1 --remote-debugging-port=" + port },
    stdio: ["ignore", "ignore", "pipe"], windowsHide: false,
  });
  let launchError = "";
  app.stderr.on("data", chunk => { launchError = (launchError + chunk).slice(-1800); });
  let browser;
  t.after(async () => {
    if (app.exitCode === null && app.pid) {
      try { execFileSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" }); } catch { }
    }
    await browser?.close().catch(() => undefined);
  });
  let ready = false;
  for (let i = 0; i < 160 && !ready; ++i) {
    assert.equal(app.exitCode, null, "Installed Praxis stayed open: " + launchError);
    ready = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(600) })
      .then(response => response.ok).catch(() => false);
    if (!ready) await delay(250);
  }
  if (!ready) {
    const report = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$p=Get-Process -Id " + app.pid + "; $w=@(Get-CimInstance Win32_Process -Filter \"name='msedgewebview2.exe'\"); [pscustomobject]@{window=($p.MainWindowHandle -ne 0);webviews=$w.Count;attached=@($w|Where-Object ParentProcessId -eq " + app.pid + ").Count;requestedPort=@($w|Where-Object CommandLine -match 'remote-debugging-port=" + port + "').Count;listeners=@(Get-NetTCPConnection -State Listen -LocalPort " + port + " -ErrorAction SilentlyContinue).Count}|ConvertTo-Json -Compress"],
      { encoding: "utf8", windowsHide: true });
    throw new Error("Installed WebView2 connection failed: " + report.trim());
  }
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  let page;
  for (let i = 0; i < 100 && !page; ++i) {
    page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith("http://tauri.localhost"));
    if (!page) await delay(200);
  }
  assert.ok(page, "Installed application window is serving its embedded frontend");
  console.log("Installed WebView2 %s: %s", browser.version(), observation);
  page.setDefaultTimeout(8000);
  const init = typeof options.initialize === "function" ? "(" + options.initialize + ")(" + JSON.stringify(options.initializeArg) + ")"
    : options.initialize?.content ?? options.initialize ?? "";
  await page.addInitScript({ content: init + ";\n(" + mockReads + ")(" + (options.workspaceConnected !== false) + ");" });
  await page.goto("about:blank");
  await page.goto("http://tauri.localhost/" + fragment);
  return page;
}

function mockReads(defaultConnected) {
  const ordinaryFetch = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.hostname !== "ipc.localhost") return ordinaryFetch(input, options);
    const command = decodeURIComponent(url.pathname.slice(1));
    let state = "ok", data;
    try {
      data = await window.fixtureIPC.invoke(command, JSON.parse(options?.body || "{}"));
      if (defaultConnected && command === "host_status" && data.stage === "ready" && !data.managerConnection) {
        data = { ...data, managerConnection: "connected" };
      }
    } catch (error) {
      state = "error";
      data = error instanceof Error ? { code: "unavailable", message: "Fixture operation unavailable." } : error;
    }
    return new Response(JSON.stringify(data ?? null), { headers: { "Content-Type": "application/json", "Tauri-Response": state } });
  };
}

