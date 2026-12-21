import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const wide = { width: 1280, height: 800 };
const narrow = { width: 360, height: 620 };
const sol = { id: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"] };
const terra = { id: "gpt-6.1-terra", efforts: ["none", "low", "medium", "high", "xhigh"] };
const codexOption = { kind: "hermesCodex", managerModel: sol.id, workerModel: terra.id,
  managerEffort: "high", workerEffort: "medium", models: [sol, terra], credentialDetected: false };
const onboardingInventory = {
  nodeVersion: "24.22.3", systemNodeVersion: "22.18.0", hermesVersion: null, hermesReady: false,
  hermesMinimumVersion: "0.23.5", hermesUpdateRequired: false,
  hermesCodexSignIn: false,
  axiomRequired: true, axiomReady: true, managerProfile: "praxis-manager", managerReady: false,
  workerProfile: "praxis-worker", workerReady: false, localAccessReady: false, provider: "choose",
  installedTools: ["codex", "claudeCode"],
  providers: [
    { kind: "existingHermes", managerModel: "saved-model", workerModel: "saved-model",
      managerEffort: null, workerEffort: null, models: [{ id: "saved-model", efforts: [] }], credentialDetected: true },
    codexOption,
    { kind: "openai", managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra",
      managerEffort: "high", workerEffort: "medium", models: [sol, terra], credentialDetected: false },
    { kind: "anthropic", managerModel: "claude-opus-5-5", workerModel: "claude-sonnet-5-5",
      managerEffort: "high", workerEffort: "medium", models: [
        { id: "claude-opus-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
        { id: "claude-sonnet-5-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
      ], credentialDetected: true },
    { kind: "ollama", managerModel: "local-a:latest", workerModel: "local-a:latest",
      managerEffort: null, workerEffort: null, models: ["local-a:latest", "local-b:latest"].map((id) => ({ id, efforts: [] })), credentialDetected: false },
  ],
  manual: false, problem: null,
};

function installFixture(options = {}) {
  let host = options.host ?? "starting";
  let managerConnection = options.managerConnection ?? "unconfigured";
  let retries = 0;
  let unlocks = 0;
  let settings = options.settings ?? { manager: { profile: "praxis-manager", runtime: "hermes", model: null }, display: { autoPresent: true } };
  let inventory = options.inventory;
  const savedImport = options.persistAgentImport && sessionStorage.getItem("setupAgentImportFixture");
  if (savedImport) inventory = { ...inventory, agentImport: { ...inventory.agentImport, choice: JSON.parse(savedImport) } };
  let setupRequest = null;
  const setupProgress = [];
  let finishSetup;
  let runtimeDestination;
  const runtimeDestinations = [...(options.runtimeDestinations ?? [])];
  const runtimeArchiveApprovals = [];
  let settleConnection;
  let signInProgress;
  let finishSignIn;
  let completeLogin = false;
  let expiredLogin = false;
  let signInAttempt = options.recoverSignIn ? Number(sessionStorage.getItem("fixtureSignInAttempt")) : 0;
  let finishCancel;
  let finishVerification;
  let holdInspection = false;
  let holdPreviousHealth = false;
  let releasePreviousHealth;
  const openedPages = [];
  const signInRequests = [];
  window.isTauri = true;
  window.setupFixture = {
    runtimeArchiveApprovals,
    failHost() { host = "unavailable"; },
    setInventory(next) { inventory = next; },
    setManagerConnection(next) {
      managerConnection = next;
      if (next === "connected") settleConnection?.();
    },
    settings() { return settings; },
    requests() { return { retries, unlocks }; },
    setupRequest() { return setupRequest; },
    setupStage(stage, attempt = setupProgress.length - 1) { setupProgress[attempt]?.onmessage(stage); },
    get setupCount() { return setupProgress.length; },
    finishSetup() { finishSetup(); },
    signInStage(stage) { signInProgress?.onmessage(stage); },
    finishSignIn() { finishSignIn(); },
    openedPages() { return openedPages; },
    signInRequests() { return signInRequests; },
    completeLogin() { completeLogin = true; },
    expireLogin() { expiredLogin = true; },
    finishCancel() { finishCancel(); },
    get verifyingSignIn() { return Boolean(finishVerification); },
    holdInspection() { holdInspection = true; },
    finishVerification() { finishVerification(); },
    holdPreviousHealth() { holdPreviousHealth = true; },
    get previousHealthPending() { return Boolean(releasePreviousHealth); },
    releasePreviousHealth() { releasePreviousHealth(); },
  };
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    unregisterCallback: () => {},
    async invoke(command, args) {
      switch (command) {
        case "setup_environment":
          return options.environment ?? { os: "linux", architecture: "x64", hostDirectory: "/usr/lib/Praxis/host" };
        case "inspect_setup":
          if (holdInspection || (completeLogin && options.deferVerification)) {
            holdInspection = false;
            await new Promise((resolve) => { finishVerification = resolve; });
          }
          if (inventory) return inventory;
          throw new Error("Fixture uses manual setup");
        case "pick_hermes_worker_destination":
          runtimeArchiveApprovals.push(args?.archiveFor ?? null);
          return runtimeDestination = runtimeDestinations.shift() ?? null;
        case "test_setup_connection":
          if (args.request.kind === "ollama") {
            return { status: "usable", models: [{ id: "local-a:latest", efforts: [] }], message: null };
          }
          return args.request.apiKey === "fixture-restored"
            ? { status: "usable", models: [{ id: "gpt-6.2-sol", efforts: [] }], message: null }
            : { status: "needsCredential", models: [], message: "The provider rejected the API key. Replace it and retry." };
        case "apply_setup":
          setupRequest = args.request;
          if (options.persistAgentImport && setupRequest.agentImport) {
            sessionStorage.setItem("setupAgentImportFixture", JSON.stringify(setupRequest.agentImport));
          }
          setupProgress.push(args.progress);
          if (setupRequest.hermesWorkerRuntime === "stage") {
            const directory = setupRequest.hermesWorkerDestination && runtimeDestination?.directory;
            inventory = { ...inventory, hermesWorkerRuntime: { status: "staged", ...(directory && { directory }) } };
            return inventory;
          }
          if (!inventory.hermesReady) args.progress?.onmessage("downloadingHermes");
          if (options.deferSetup) await new Promise((resolve) => { finishSetup = resolve; });
          if (options.applyProblem) return { ...inventory, problem: options.applyProblem };
          if (!inventory.hermesReady) args.progress?.onmessage("verifyingHermes");
          inventory = { ...inventory, hermesVersion: inventory.hermesMinimumVersion, hermesReady: true, hermesUpdateRequired: false,
            managerReady: true, workerReady: true, localAccessReady: true, provider: "ready",
            agentImportReceipt: options.importReceipt ?? inventory.agentImportReceipt };
          if (options.importReceipt && setupRequest.agentImport && inventory.agentImport) {
            inventory.agentImport = { ...inventory.agentImport, choice: setupRequest.agentImport };
          }
          if (options.deferConnection && managerConnection !== "connected") {
            args.progress?.onmessage("connecting");
            const verified = await new Promise((resolve) => {
              const deadline = setTimeout(() => resolve(false), 45_000);
              settleConnection = () => { clearTimeout(deadline); resolve(true); };
            });
            if (!verified) throw { code: "host_timed_out", message: "Praxis could not connect to the Hermes Manager." };
          } else managerConnection = "connected";
          return inventory;
        case "setup_model_catalog": {
          const models = options.catalogs?.[args.request.kind] ?? inventory.providers.find(({ kind }) => kind === args.request.kind)?.models ?? [];
          return { live: true, models, problem: null };
        }
        case "setup_codex_sign_in":
          if (args.request.action === "recover" && !signInAttempt) {
            return { stage: "idle", attempt: null, canOpenBrowser: false, deviceCode: null, problem: null };
          }
          signInRequests.push(args.request);
          if (args.request.action === "start") {
            signInAttempt += 1;
            if (options.recoverSignIn) sessionStorage.setItem("fixtureSignInAttempt", String(signInAttempt));
            expiredLogin = false;
            if (options.deferSignIn) {
              signInProgress = args.progress;
              await new Promise((resolve) => { finishSignIn = resolve; });
              signInProgress?.onmessage("verifyingHermes");
            }
          } else if (args.request.action === "cancel") {
            if (options.recoverSignIn) sessionStorage.removeItem("fixtureSignInAttempt");
            if (options.deferCancel) await new Promise((resolve) => { finishCancel = resolve; });
            return { stage: "cancelled", attempt: signInAttempt, canOpenBrowser: false, deviceCode: null,
              problem: "ChatGPT sign-in was canceled. Sign in again when you are ready." };
          } else if (args.request.action === "status" && expiredLogin) {
            return { stage: "expired", attempt: signInAttempt, canOpenBrowser: false, deviceCode: null,
              problem: "The ChatGPT sign-in expired. Sign in again when you are ready." };
          }
          if (args.request.action === "status" && completeLogin) {
            inventory = { ...inventory, hermesVersion: inventory.hermesMinimumVersion, hermesReady: true, hermesUpdateRequired: false,
              hermesCodexSignIn: true,
              providers: inventory.providers.map((option) => option.kind === "hermesCodex" ? { ...option, credentialDetected: true } : option) };
            return { stage: "complete", attempt: signInAttempt, canOpenBrowser: false, deviceCode: null, problem: null };
          }
          return { stage: "pending", attempt: signInAttempt, canOpenBrowser: Boolean(options.reopenSignIn),
            deviceCode: null, problem: null };
        case "open_setup_provider_page":
          openedPages.push(args.page);
          return null;
        case "review_desktop_request": {
          if (args.operation.kind === "list") return { items: [] };
          throw new Error("Unconfigured desktop review");
        }
        case "host_status":
          if (holdPreviousHealth) {
            holdPreviousHealth = false;
            await new Promise((resolve) => { releasePreviousHealth = resolve; });
            return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected" };
          }
          if (host === "unavailable") {
            throw { code: "host_unavailable", message: "The local Praxis host resources are missing." };
          }
          return host === "ready"
            ? { stage: "ready", nodeVersion: "24.22.3", managerConnection }
            : { stage: "starting", nodeVersion: null, retryAfterMs: 40 };
        case "retry_host":
          retries += 1;
          host = "ready";
          return null;
        case "read_settings":
          return settings;
        case "save_settings":
          settings = args.settings;
          return settings;
        case "unlock_manager":
          unlocks += 1;
          throw { code: "setup_required", message: "Configure the local operator and named Hermes manager." };
        default:
          throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
  };
}

test("Setup fences conflicting actions until the saved sign-in is verified", async (t) => {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true, providers: [codexOption] };
  const page = await open(t, wide, "setup-codex-verification-fence", "", {
    initialize: `(${installFixture})(${JSON.stringify({ host: "ready", inventory, deferVerification: true })})`,
    workspaceConnected: false,
  });
  await page.getByLabel("Provider for both profiles").selectOption("hermesCodex");
  await page.getByRole("button", { name: "Sign in with ChatGPT", exact: true }).click();
  await page.getByText("Finish signing in with ChatGPT in your browser.").waitFor();
  await page.evaluate(() => window.setupFixture.completeLogin());
  await page.waitForFunction(() => window.setupFixture.verifyingSignIn);
  const advance = page.getByRole("button", { name: "Advanced setup", exact: true });
  assert.equal(await advance.isDisabled(), true, "Advanced setup must remain disabled during sign-in verification");
  await advance.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  assert.equal(await page.getByRole("heading", { name: "Check the local Praxis host", exact: true }).count(), 0);
  await page.evaluate(() => window.setupFixture.finishVerification());
  await page.getByText(/Hermes is signed in to ChatGPT/).waitFor();
});

test("Setup ignores progress from a previous attempt while protecting the retry", async (t) => {
  const page = await open(t, wide, "setup-stale-progress", "", {
    initialize: `(${installFixture})(${JSON.stringify({
      host: "ready", inventory: onboardingInventory, deferSetup: true, applyProblem: "A disposable first attempt failed.",
    })})`,
    workspaceConnected: false,
  });
  const approve = page.getByRole("button", { name: "Approve and set up", exact: true });
  await approve.focus();
  await approve.press("Enter");
  await page.getByText("Downloading Hermes Agent…", { exact: true }).waitFor();
  await page.evaluate(() => window.setupFixture.finishSetup());
  await page.getByRole("button", { name: "Back to Setup", exact: true }).click();
  await approve.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  const progress = page.getByRole("status").filter({ hasText: "Downloading Hermes Agent…" });
  await progress.waitFor();
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 2);
  await page.evaluate(() => window.setupFixture.setupStage("preparingWorker", 0));
  assert.equal(await progress.isVisible(), true, "An old attempt must not change the retry's progress");
  await page.evaluate(() => window.setupFixture.finishSetup());
  await page.getByRole("button", { name: "Back to Setup", exact: true }).waitFor();
});

test("Setup waits for fresh Manager health after the native reload", async (t) => {
  const page = await open(t, wide, "setup-stale-host-health", "", {
    initialize: `(${installFixture})(${JSON.stringify({
      host: "ready", inventory: onboardingInventory, deferSetup: true, deferConnection: true,
    })})`,
    workspaceConnected: false,
  });
  await page.getByRole("button", { name: "Approve and set up", exact: true }).click();
  await page.getByText("Downloading Hermes Agent…", { exact: true }).waitFor();
  await page.evaluate(() => {
    window.setupFixture.holdPreviousHealth();
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => window.setupFixture.previousHealthPending);
  await page.evaluate(() => window.setupFixture.finishSetup());
  await page.getByText("Connecting to the Hermes Manager…", { exact: true }).waitFor();
  await page.evaluate(() => window.setupFixture.releasePreviousHealth());
  const complete = page.getByRole("dialog", { name: "Hermes installed and connected" });
  await assert.rejects(complete.waitFor({ timeout: 300 }), /Timeout/,
    "A health check begun before the reload cannot complete Setup");
  await page.evaluate(() => {
    window.setupFixture.setManagerConnection("connected");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await complete.waitFor();
});

test("a busy routed Setup rejects a competing URL change and keeps the composer inert", async (t) => {
  const page = await open(t, wide, "setup-navigation-fence", "#/setup", {
    initialize: `(${installFixture})(${JSON.stringify({
      host: "ready", managerConnection: "connected", inventory: onboardingInventory,
    })})`,
    workspaceConnected: false,
  });
  await page.getByRole("button", { name: "Menu", exact: true }).waitFor();
  const scan = page.getByRole("button", { name: "Scan again", exact: true });
  await page.evaluate(() => window.setupFixture.holdInspection());
  await scan.click();
  await page.waitForFunction(() => window.setupFixture.verifyingSignIn);
  await page.locator("praxis-command-bar[inert]").waitFor();
  assert.equal(await page.locator("praxis-command-bar").evaluate((composer) => composer.inert), true);
  await page.evaluate(() => { window.location.hash = "#/overview"; });
  await page.waitForFunction(() => window.location.hash === "#/setup");
  await page.getByRole("heading", { name: "Setup", exact: true }).waitFor();
  await page.evaluate(() => window.setupFixture.finishVerification());
  await page.getByRole("button", { name: "Menu", exact: true }).waitFor();
});

test("Setup keeps browser access available, fences cancellation, and retries expired sign-in", async (t) => {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true, providers: [codexOption] };
  const page = await open(t, narrow, "setup-codex-retry", "", {
    initialize: `(${installFixture})(${JSON.stringify({ host: "ready", inventory, deferCancel: true, reopenSignIn: true })})`,
    workspaceConnected: false,
  });
  await page.getByLabel("Provider for both profiles").selectOption("hermesCodex");
  const start = page.getByRole("button", { name: "Sign in with ChatGPT", exact: true });
  await start.click();
  const browser = page.getByRole("button", { name: "Open ChatGPT in browser", exact: true });
  await browser.click();
  const cancel = page.getByRole("button", { name: "Cancel sign-in", exact: true });
  await cancel.click({ trial: true });
  await cancel.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await browser.and(page.locator("button:disabled")).waitFor();
  assert.equal(await browser.isDisabled(), true);
  assert.equal(await cancel.isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.setupFixture.signInRequests()
    .filter(({ action }) => action === "cancel" || action === "openBrowser")),
    [{ action: "openBrowser", attempt: 1 }, { action: "cancel", attempt: 1 }]);
  await page.evaluate(() => window.setupFixture.finishCancel());
  await page.getByText(/ChatGPT sign-in was canceled/).waitFor();
  await start.click();
  await page.evaluate(() => window.setupFixture.expireLogin());
  await page.getByText(/The ChatGPT sign-in expired/).waitFor();
  await start.click();
  await page.getByText("Finish signing in with ChatGPT in your browser.").waitFor();
  assert.equal(await page.evaluate(() => window.setupFixture.signInRequests()
    .filter(({ action }) => action === "start").length), 3);
});

test("a fresh renderer recovers and can safely cancel an existing native sign-in", async (t) => {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true, providers: [codexOption] };
  const page = await open(t, narrow, "setup-codex-recover", "", {
    initialize: `(${installFixture})(${JSON.stringify({ host: "ready", inventory, recoverSignIn: true, reopenSignIn: true })})`,
    workspaceConnected: false,
  });
  await page.getByLabel("Provider for both profiles").selectOption("hermesCodex");
  await page.getByRole("button", { name: "Sign in with ChatGPT", exact: true }).click();
  const cancel = page.getByRole("button", { name: "Cancel sign-in", exact: true });
  await cancel.waitFor();
  await page.reload();
  await page.getByRole("button", { name: "Open ChatGPT in browser", exact: true }).waitFor();
  await cancel.click();
  await page.getByText(/ChatGPT sign-in was canceled/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.setupFixture.signInRequests()
    .filter(({ action }) => action === "cancel")), [{ action: "cancel", attempt: 1 }]);
});

test("a fresh renderer waits for native Apply and validates its saved state before enabling Setup", async (t) => {
  const page = await open(t, wide, "setup-apply-recover", "", {
    workspaceConnected: false,
    initialize: `(${installFixture})(${JSON.stringify({ host: "ready", inventory: onboardingInventory })});
      const native = window.__TAURI_INTERNALS__;
      const invoke = native.invoke.bind(native);
      native.invoke = async (command, args) => {
        if (command === "apply_setup") {
          sessionStorage.setItem("fixtureNativeApply", "running");
          args.progress.onmessage("preparingManager");
          return new Promise(() => {});
        }
        if (command === "inspect_setup" && sessionStorage.getItem("fixtureNativeApply")) {
          throw { code: "setup_busy", message: "Praxis is already running a Setup operation." };
        }
        return invoke(command, args);
      };`,
  });
  await page.getByRole("button", { name: "Approve and set up", exact: true }).click();
  await page.getByText("Preparing the Manager profile…", { exact: true }).waitFor();
  await page.reload();
  const waiting = page.getByRole("heading", { name: "Setup in progress", exact: true });
  await waiting.waitFor();
  assert.equal(await page.getByRole("button", { name: "Continue", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Approve and set up", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Close window", exact: true }).isEnabled(), true);
  await page.evaluate((inventory) => {
    window.setupFixture.setInventory({
      ...inventory, hermesVersion: "0.23.5", hermesReady: true, managerReady: true,
      workerReady: true, localAccessReady: true, provider: "ready",
    });
    sessionStorage.removeItem("fixtureNativeApply");
  }, onboardingInventory);
  await page.getByRole("button", { name: "Finish setup", exact: true }).waitFor();
  assert.equal(await waiting.count(), 0);
});

test("first run explains detected requirements and provisions only after approval", async (t) => {
  const page = await open(t, narrow, "setup-install-approval", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({
      host: "ready", inventory: onboardingInventory, deferSetup: true, deferConnection: true,
    })})`,
    workspaceConnected: false,
  });
  const requirements = page.getByRole("list", { name: "Praxis requirements" });
  await requirements.getByText("Node.js", { exact: true }).waitFor();
  await requirements.getByText(/Bundled 24\.22\.3/).waitFor();
  await requirements.getByText("Missing. Install Hermes Agent 0.23.5 or newer.").waitFor();
  const provider = requirements.getByRole("listitem").filter({ has: page.getByText("Model provider", { exact: true }) });
  const choose = page.getByLabel("Provider for both profiles");
  await choose.waitFor();
  assert.equal(await choose.inputValue(), "existingHermes");
  await provider.getByText("✓", { exact: true }).waitFor();
  await page.getByText(/Use saved-model for both profiles/).waitFor();
  const actions = page.getByRole("list", { name: "Setup actions" });
  await actions.getByText(/praxis-manager.*will be created/).waitFor();
  await actions.getByText(/praxis-worker.*will be created/).waitFor();
  assert.equal(await requirements.getByText("Manager profile", { exact: true }).count(), 0);
  assert.equal(await actions.getByText("○", { exact: true }).count(), 0);
  assert.ok(await requirements.evaluate((list) => list.nextElementSibling?.tagName === "HR"));
  assert.equal(await page.getByRole("checkbox").count(), 0);
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
  for (const viewport of [narrow, { width: 1120, height: 760 }]) {
    await page.setViewportSize(viewport);
    for (const [list, count] of [[requirements, 4], [actions, 3]]) {
      const stacked = await list.getByRole("listitem").evaluateAll((elements, count) => {
        const rows = elements.map((element) => element.getBoundingClientRect());
        return rows.length === count && rows.every((row, index) => index === 0 ||
          (Math.abs(row.left - rows[0].left) < 1 && Math.abs(row.width - rows[0].width) < 1 && row.top >= rows[index - 1].bottom));
      }, count);
      assert.ok(stacked, `each list forms one column of rows at ${viewport.width}px`);
    }
    await assertLayout(page);
  }
  const approve = page.getByRole("button", { name: "Approve and set up" });
  assert.equal(await approve.isEnabled(), true);
  const approval = await approve.boundingBox();
  await capture(page, "setup-install-approval");
  assert.ok(approval && approval.y + approval.height <= 760, "approval is in view at the default desktop size");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await approve.click();
  await page.getByRole("heading", { name: "Setting up Praxis" }).waitFor();
  await page.getByRole("status").getByText("Downloading Hermes Agent…").waitFor();
  assert.equal(await page.locator(".spinner").evaluate((spinner) => getComputedStyle(spinner).animationName), "none");
  assert.equal(await requirements.count(), 0);
  assert.equal(await actions.count(), 0);
  assert.equal(await choose.count(), 0);
  await page.setViewportSize(narrow);
  await assertLayout(page);
  await page.evaluate(() => window.setupFixture.setupStage("installingDependencies"));
  await page.getByRole("status").getByText("Installing Python dependencies…").waitFor();
  await capture(page, "setup-install-progress");
  assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest()), {
    approved: true, agentImport: null, provider: {
      kind: "existingHermes", managerModel: "saved-model", workerModel: "saved-model", managerEffort: null, workerEffort: null, apiKey: null,
    },
  });
  await page.evaluate(() => window.setupFixture.finishSetup());
  await page.getByRole("status").getByText("Connecting to the Hermes Manager…").waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.evaluate(() => {
    window.setupFixture.setManagerConnection("connected");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const complete = page.getByRole("dialog", { name: "Hermes installed and connected" });
  const enter = complete.getByRole("button", { name: "Go to workspace" });
  await enter.waitFor();
  assert.ok(await enter.evaluate((button) => button === document.activeElement));
  assert.equal(await page.getByRole("textbox", { name: "Operator token" }).count(), 0);
  await assertLayout(page);
  await capture(page, "setup-install-complete");
  await page.keyboard.press("Enter");
  await page.locator('[data-view="manager"]').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Command");
});

test("setup explains an invalid packaged policy before approval and clears the problem after repair", async (t) => {
  const problem = "The bundled Axiom policy is missing or invalid. Reinstall Praxis.";
  const page = await open(t, wide, "setup-invalid-packaged-policy", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({
      host: "ready", inventory: { ...onboardingInventory, axiomReady: false, problem },
    })})`,
    workspaceConnected: false,
  });
  const approve = page.getByRole("button", { name: "Approve and set up", exact: true });
  await approve.waitFor();
  assert.equal(await approve.isDisabled(), true);
  const repair = page.getByRole("status").getByText(problem, { exact: true });
  await repair.waitFor({ timeout: 3000 });
  await page.evaluate((inventory) => window.setupFixture.setInventory(inventory), onboardingInventory);
  await page.getByRole("button", { name: "Scan again", exact: true }).click();
  await repair.waitFor({ state: "hidden" });
  assert.equal(await approve.isEnabled(), true);
});

test("setup errors open a dialog and return to the same provider on dismissal", async (t) => {
  const problem = "Praxis could not download or prepare Hermes Agent. Check the network connection and try again.";
  const page = await open(t, narrow, "setup-install-error", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({
      host: "ready", inventory: onboardingInventory, applyProblem: problem,
    })})`,
    workspaceConnected: false,
  });
  const choose = page.getByLabel("Provider for both profiles");
  await choose.selectOption("ollama");
  await page.getByRole("button", { name: "Approve and set up" }).click();
  const error = page.getByRole("dialog", { name: "Setup failed" });
  await error.getByText(problem).waitFor();
  assert.equal(await choose.count(), 0);
  const back = error.getByRole("button", { name: "Back to Setup" });
  assert.ok(await back.evaluate((button) => button === document.activeElement));
  await capture(page, "setup-install-error");
  await page.keyboard.press("Escape");
  await choose.waitFor();
  assert.equal(await choose.inputValue(), "ollama");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Approve and set up" }).isEnabled(), true);
});

test("Setup displays a connection error when the prepared Manager does not start", async (t) => {
  const page = await open(t, wide, "setup-connection-timeout", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({
      host: "ready", inventory: onboardingInventory, deferConnection: true,
    })})`,
    workspaceConnected: false,
  });
  await page.clock.install();
  await page.getByRole("button", { name: "Approve and set up" }).click();
  await page.getByRole("status").getByText("Connecting to the Hermes Manager…").waitFor();
  await page.clock.fastForward(46_000);
  const error = page.getByRole("dialog", { name: "Setup failed" });
  await error.getByText(/Praxis could not connect to the Hermes Manager/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Go to workspace" }).count(), 0);
});

test("an approved Settings repair reports its result after the native host reconnects", async (t) => {
  const inventory = { ...onboardingInventory, hermesReady: true, hermesVersion: "0.23.5", provider: "ready",
    managerReady: true, workerReady: true, managerModelReady: true, workerModelReady: true, localAccessReady: true };
  const settings = { schemaVersion: 1, policy: { axiomEnabled: true, profiles: [] },
    manager: { profile: "praxis-manager", runtime: "hermes", model: null }, worker: { runtime: "hermes", model: null },
    budgets: { maxTaskTokens: null, maxTaskUsd: null }, memory: { enabled: true }, display: { autoPresent: true } };
  const page = await open(t, wide, "pax19-settings-reconnect", "#/settings", {
    initialize: installFixture, initializeArg: { inventory, settings, host: "ready", managerConnection: "connected", deferSetup: true },
  });
  const choose = page.getByLabel("Provider for both profiles");
  await choose.selectOption("existingHermes");
  await page.getByRole("button", { name: "Approve connection update" }).click();
  await page.waitForFunction(() => window.setupFixture.setupCount === 1);
  await page.evaluate(() => window.setupFixture.setManagerConnection("unavailable"));
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor({ state: "hidden", timeout: 6000 });
  await page.evaluate(() => {
    window.setupFixture.setManagerConnection("connected");
    window.setupFixture.finishSetup();
  });
  await page.getByRole("button", { name: "Open workspace", exact: true }).click({ timeout: 9000 });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByText("Connection updated.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 1);
});
test("Setup and Settings test connections and retry an expired credential in the same control", async (t) => {
  for (const [location, connected] of [["setup", false], ["settings", true]]) {
    const inventory = { ...onboardingInventory, hermesReady: true, hermesVersion: "0.23.5",
      managerModelReady: true, workerModelReady: false,
      providers: onboardingInventory.providers.map((provider) => provider.kind !== "existingHermes" ? provider : {
        ...provider, managerModel: "saved-manager", workerModel: "saved-worker",
        models: [{ id: "saved-manager", efforts: [] }, { id: "saved-worker", efforts: [] }],
      }) };
    const settings = { schemaVersion: 1, policy: { axiomEnabled: true, profiles: [] },
      manager: { profile: "praxis-manager", runtime: "hermes", model: null }, worker: { runtime: "hermes", model: null },
      budgets: { maxTaskTokens: null, maxTaskUsd: null }, memory: { enabled: true }, display: { autoPresent: true } };
    const page = await open(t, wide, `pax19-${location}-connection`, `#/${location}`, {
      initialize: installFixture, initializeArg: { inventory, settings, host: "ready", managerConnection: connected ? "connected" : "unconfigured" },
      workspaceConnected: connected,
    });
    const section = page.getByRole("region", { name: "Model connections" });
    const picker = section.getByRole("combobox", { name: "Provider for both profiles" });
    await picker.selectOption("existingHermes");
    await section.getByText("Manager uses saved-manager. Worker uses saved-worker.").waitFor();
    await picker.selectOption("ollama");
    await section.getByRole("button", { name: "Test connection" }).click();
    await section.getByText("Ollama connection verified.").waitFor();
    await picker.selectOption("openai");
    await section.getByLabel("OpenAI API key").fill("fixture-expired");
    await section.getByRole("button", { name: "Test connection" }).click();
    await section.getByText("The provider rejected the API key. Replace it and retry.").waitFor();
    assert.match(await section.innerText(), /Ollama connection verified/);
    await section.getByLabel("OpenAI API key").fill("fixture-restored");
    await section.getByRole("button", { name: "Retry test" }).click();
    await section.getByText("OpenAI API connection verified.").waitFor();
    assert.doesNotMatch(await section.innerText(), /fixture-(expired|restored)/);
    await capture(page, `pax19-${location}-recovered`);
  }
});

test("Setup selects usable detections from a scan and retains explicit provider choices", async (t) => {
  const openai = onboardingInventory.providers.find(({ kind }) => kind === "openai");
  const anthropic = onboardingInventory.providers.find(({ kind }) => kind === "anthropic");
  const ollama = onboardingInventory.providers.find(({ kind }) => kind === "ollama");
  const inventory = { ...onboardingInventory, providers: [openai, { ...anthropic, credentialDetected: false }] };
  const page = await open(t, wide, "setup-provider-scan", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory })})`,
    workspaceConnected: false,
  });
  const choose = page.getByLabel("Provider for both profiles");
  const row = page.getByRole("list", { name: "Praxis requirements" }).getByRole("listitem")
    .filter({ has: page.getByText("Model provider", { exact: true }) });
  const scan = page.getByRole("button", { name: "Scan again" });
  await scan.waitFor();
  await row.getByText(/Codex CLI and Claude Code/).waitFor();
  assert.equal(await choose.inputValue(), "");
  await row.getByText("○", { exact: true }).waitFor();

  const scanWith = async (providers, expected) => {
    await page.evaluate((next) => window.setupFixture.setInventory(next), { ...inventory, providers });
    await scan.click();
    await page.waitForFunction((expected) => {
      const select = document.getElementById("setup-provider");
      return select?.value === expected && !select.disabled;
    }, expected);
  };
  await scanWith([...inventory.providers, ollama], "ollama");
  assert.equal(await choose.inputValue(), "ollama");
  await row.getByText("✓", { exact: true }).waitFor();
  await scanWith([openai, anthropic], "anthropic");
  assert.equal(await choose.inputValue(), "anthropic");
  await row.getByText("✓", { exact: true }).waitFor();

  await choose.selectOption("openai");
  await page.getByLabel("OpenAI API key").waitFor();
  await row.getByText("○", { exact: true }).waitFor();
  await scanWith(onboardingInventory.providers, "openai");
  await choose.locator('option[value="existingHermes"]').waitFor({ state: "attached" });
  assert.equal(await choose.inputValue(), "openai");
  await row.getByText("○", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Approve and set up" }).isDisabled(), true);
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
});

test("Setup renders with the bundled Montserrat font", async (t) => {
  const page = await open(t, wide, "setup-montserrat", "", { workspaceConnected: false });
  const font = await page.getByRole("heading", { name: "Setup", exact: true }).evaluate(async (heading) => {
    const face = await document.fonts.load('650 16px "Montserrat"', "Praxis Åäö");
    return { family: getComputedStyle(heading).fontFamily, loaded: face.some((entry) => entry.status === "loaded") };
  });
  assert.match(font.family, /^Montserrat\b/i);
  assert.equal(font.loaded, true);
});

test("Setup shows a saved Codex sign-in alongside the separately selected model", async (t) => {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.1", hermesCodexSignIn: true,
    providers: onboardingInventory.providers.map((option) => option.kind === "hermesCodex" ? { ...option, credentialDetected: true } : option),
  };
  const page = await open(t, { width: 1120, height: 760 }, "setup-codex-signin", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory })})`,
    workspaceConnected: false,
  });
  await page.getByText(/Codex sign-in found in your existing Hermes home/).waitFor();
  const select = page.getByLabel("Provider for both profiles");
  assert.equal(await select.inputValue(), "existingHermes");
  const approval = await page.getByRole("button", { name: "Approve and set up" }).boundingBox();
  assert.ok(approval && approval.y + approval.height <= 760, "the approval stays in view when a sign-in is detected");
  await select.selectOption("openai");
  const key = page.getByLabel("OpenAI API key");
  await key.waitFor();
  await page.getByRole("button", { name: "Use ChatGPT subscription" }).waitFor();
  assert.equal(await key.inputValue(), "");
  assert.equal(await page.getByText(/Key detected. Leave this field blank/).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Approve and set up" }).isDisabled(), true);
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);

  await page.getByRole("button", { name: "Use ChatGPT subscription" }).click();
  await page.getByText(/share that subscription sign-in/).waitFor();
  assert.equal(await page.getByLabel(/Manager model/).inputValue(), "gpt-6.2-sol");
  assert.equal(await page.getByLabel("Worker model", { exact: true }).inputValue(), "gpt-6.1-terra");
  assert.equal(await page.getByLabel("Worker effort").inputValue(), "medium");
  assert.equal(await page.getByLabel("Manager effort").inputValue(), "high");
  assert.equal(await key.count(), 0);
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
  await page.getByRole("button", { name: "Approve and set up" }).click();
  await page.getByRole("button", { name: "Go to workspace" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest()), {
    approved: true, agentImport: null, provider: {
      kind: "hermesCodex", managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra",
      managerEffort: "high", workerEffort: "medium", apiKey: null,
    },
  });
});

test("first-run Codex install and existing Hermes sign-in both wait for consent and load account models", async (t) => {
  for (const install of [false, true]) {
    const inventory = { ...onboardingInventory, hermesVersion: install ? null : "0.23.5", hermesReady: !install,
      providers: [codexOption] };
    const alternate = { id: "gpt-6-luna", efforts: ["low", "medium", "high", "xhigh", "max"] };
    const accountCatalog = [alternate, { id: "gpt-6-sol", efforts: ["low", "medium", "high", "max"] }];
    const page = await open(t, wide, `setup-codex-${install ? "fresh" : "installed"}`, "", {
      initialize: `(${installFixture.toString()})(${JSON.stringify({
        host: "ready", inventory, catalogs: { hermesCodex: accountCatalog }, deferSignIn: install,
      })})`,
      workspaceConnected: false,
    });
    await page.getByLabel("Provider for both profiles").selectOption("hermesCodex");
    const checkbox = page.getByRole("checkbox", { name: "Sign in to ChatGPT after installing Hermes" });
    if (install) {
      assert.equal(await page.getByRole("button", { name: "Sign in with ChatGPT" }).isDisabled(), true);
      await checkbox.check();
    } else assert.equal(await checkbox.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.setupFixture.signInRequests()), []);
    await page.getByRole("button", { name: install ? "Approve installation and sign in" : "Sign in with ChatGPT" }).click();
    if (install) {
      await page.getByRole("heading", { name: "Setting up Praxis" }).waitFor();
      await page.evaluate(() => window.setupFixture.signInStage("downloadingHermes"));
      await page.getByRole("status").getByText("Downloading Hermes Agent…").waitFor();
      await page.evaluate(() => window.setupFixture.finishSignIn());
    }
    await page.getByText("Finish signing in with ChatGPT in your browser.").waitFor();
    assert.deepEqual((await page.evaluate(() => window.setupFixture.signInRequests()))[0],
      { action: "start", approved: true, installHermes: install });
    assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
    await page.evaluate(() => window.setupFixture.completeLogin());
    const manager = page.getByRole("combobox", { name: "Manager model" });
    const worker = page.getByRole("combobox", { name: "Worker model" });
    await manager.getByRole("option", { name: "gpt-6-luna" }).waitFor({ state: "attached" });
    assert.equal(await manager.inputValue(), "gpt-6-sol");
    assert.equal(await worker.inputValue(), "gpt-6-luna");
    await manager.selectOption("gpt-6-luna");
    await page.getByText("Advanced model tuning", { exact: true }).click();
    await page.getByRole("combobox", { name: "Manager effort" }).selectOption("xhigh");
    await page.getByRole("combobox", { name: "Worker effort" }).selectOption("low");
    assert.equal(await page.getByLabel(/API key/).count(), 0);
    await page.getByRole("button", { name: "Approve and set up" }).click();
    await page.getByRole("dialog", { name: install ? "Hermes installed and connected" : "Connection ready" })
      .getByRole("button", { name: "Go to workspace" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest()), { approved: true, agentImport: null, provider: {
      kind: "hermesCodex", managerModel: "gpt-6-luna", workerModel: "gpt-6-luna", managerEffort: "xhigh", workerEffort: "low", apiKey: null,
    } });
  }
});

test("Setup supports approved API keys, profile defaults and detected local models", async (t) => {
  const page = await open(t, { width: 1120, height: 760 }, "setup-provider", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory: onboardingInventory })})`,
    workspaceConnected: false,
  });
  const choose = page.getByLabel("Provider for both profiles");
  const manager = page.getByLabel(/Manager model/);
  const worker = page.getByLabel("Worker model", { exact: true });
  const approve = page.getByRole("button", { name: "Approve and set up" });
  await choose.selectOption("ollama");
  await worker.selectOption("local-b:latest");
  assert.equal(await manager.inputValue(), "local-a:latest");
  assert.equal(await worker.inputValue(), "local-b:latest");
  await choose.selectOption("anthropic");
  await page.getByLabel("Claude API key").waitFor();
  assert.equal(await manager.inputValue(), "claude-opus-5-5");
  assert.equal(await worker.inputValue(), "claude-sonnet-5-5");
  await page.getByText(/Key detected/).waitFor();
  assert.equal(await page.getByLabel("Claude API key").inputValue(), "");
  assert.equal(await approve.isEnabled(), true);
  await page.getByRole("button", { name: "Subscription API credits" }).click();
  await choose.selectOption("openai");
  await page.getByLabel("OpenAI API key").waitFor();
  assert.equal(await manager.inputValue(), "gpt-6.2-sol");
  assert.equal(await worker.inputValue(), "gpt-6.1-terra");
  assert.equal(await page.getByLabel("Worker effort").isVisible(), false);
  await page.getByText("Advanced model tuning", { exact: true }).click();
  assert.equal(await page.getByLabel("Worker effort").inputValue(), "medium");
  await page.getByLabel("Worker effort").selectOption("high");
  await page.getByRole("button", { name: "Create API key" }).click();
  assert.deepEqual(await page.evaluate(() => window.setupFixture.openedPages()), ["anthropicCredits", "openAiKeys"]);
  assert.equal(await approve.isDisabled(), true);
  const key = page.getByLabel("OpenAI API key");
  await key.fill("fixture-key-for-checking-the-full-value");
  assert.equal(await key.getAttribute("type"), "password");
  await page.getByRole("button", { name: "Show key" }).click();
  await page.getByRole("button", { name: "Hide key" }).waitFor();
  assert.equal(await key.getAttribute("type"), "text");
  assert.equal(await key.inputValue(), "fixture-key-for-checking-the-full-value");
  await page.getByRole("button", { name: "Hide key" }).click();
  await page.getByRole("button", { name: "Show key" }).waitFor();
  assert.equal(await key.getAttribute("type"), "password");
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
  await page.setViewportSize(narrow);
  await assertLayout(page);
  await approve.click();
  await page.getByRole("button", { name: "Go to workspace" }).waitFor();
  assert.equal(await key.count(), 0);
  assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest()), {
    approved: true, agentImport: null, provider: {
      kind: "openai", managerModel: "gpt-6.2-sol", workerModel: "gpt-6.1-terra",
      managerEffort: "high", workerEffort: "high", apiKey: "fixture-key-for-checking-the-full-value",
    },
  });
});

test("Setup tells the operator to update an older Hermes release", async (t) => {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.4+1.g6ebd6d7", hermesUpdateRequired: true };
  const page = await open(t, wide, "setup-hermes-detected", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory })})`,
    workspaceConnected: false,
  });
  const row = page.getByRole("list", { name: "Praxis requirements" }).getByRole("listitem")
    .filter({ has: page.getByText("Hermes", { exact: true }) });
  await row.getByText("Detected 0.23.4+1.g6ebd6d7. Update to Hermes Agent 0.23.5 or newer.").waitFor();
  await row.getByText("!", { exact: true }).waitFor();
  assert.equal(await row.getByText("○", { exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest()), null);
});

test("Setup shows newer or unknown Hermes versions without a version warning", async (t) => {
  const states = [
    ["0.23.10", true, wide, "ready", "Hermes Agent 0.23.10 is ready."],
    ["0.23.10", false, narrow, "unverified", "Detected 0.23.10. Praxis couldn’t verify the launcher."],
    ["unknown", false, wide, "unknown", "Detected. Praxis couldn’t verify the Hermes version."],
  ];
  for (const [version, ready, viewport, state, message] of states) {
    const inventory = { ...onboardingInventory, hermesVersion: version, hermesReady: ready };
    const page = await open(t, viewport, `setup-hermes-${state}`, "", {
      initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory })})`,
      workspaceConnected: false,
    });
    const row = page.getByRole("list", { name: "Praxis requirements" }).getByRole("listitem")
      .filter({ has: page.getByText("Hermes", { exact: true }) });
    await row.getByText(message).waitFor();
    await row.getByText(ready ? "✓" : "○", { exact: true }).waitFor();
    assert.equal(await row.getByText("!", { exact: true }).count(), 0);
  }
});

test("the operator access explanation expands and collapses with motion and supports reduced motion", async (t) => {
  const page = await open(t, wide, "setup-operator-explanation", "", {
    initialize: `(${installFixture.toString()})(${JSON.stringify({ host: "ready", inventory: onboardingInventory })})`,
    workspaceConnected: false,
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const button = page.getByRole("button", { name: "What is operator access?" });
  await button.waitFor();
  assert.equal(await button.getAttribute("aria-expanded"), "false");
  const panel = page.locator(`#${await button.getAttribute("aria-controls")}`);
  await panel.evaluate((element) => {
    const heights = [];
    window.operatorHelpHeights = heights;
    for (const type of ["transitionstart", "transitionend"]) {
      element.addEventListener(type, (event) => {
        if (event.target === element && event.propertyName === "grid-template-rows") heights.push(element.getBoundingClientRect().height);
      });
    }
  });
  assert.equal(await panel.getAttribute("aria-hidden"), "true");
  await button.press("Enter");
  await page.waitForFunction(() => window.operatorHelpHeights.length === 2);
  assert.equal(await button.getAttribute("aria-expanded"), "true");
  assert.equal(await panel.getAttribute("aria-hidden"), "false");
  await button.press("Space");
  await page.waitForFunction(() => window.operatorHelpHeights.length === 4);
  assert.equal(await button.getAttribute("aria-expanded"), "false");
  const [opening, opened, closing, closed] = await page.evaluate(() => window.operatorHelpHeights);
  assert.ok(opening < opened && closing > closed && closed === 0, "both transitions change the explanation height");
  assert.equal(await panel.getAttribute("aria-hidden"), "true");
  assert.equal(await focused(button), true);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await button.press("Enter");
  await page.getByRole("button", { name: "What is operator access?", expanded: true }).waitFor();
  assert.equal(await panel.evaluate((element) => element.getAnimations().length), 0);
  assert.ok((await panel.boundingBox())?.height > 0);
});

test("a disconnected native window exposes only Setup, even on saved workspace routes", async (t) => {
  const page = await open(t, narrow, "setup-only-deep-link", "#/overview", {
    initialize: `(${installFixture.toString()})({host:"ready"})`,
    workspaceConnected: false,
  });
  await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor({ timeout: 3_000 });
  for (const fragment of ["#/overview", "#/manager", "#/kanban", "#/reports", "#/settings"]) {
    await page.evaluate((fragment) => { location.hash = fragment; }, fragment);
    await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor();
    assert.equal(new URL(page.url()).hash, fragment);
    assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Activity", exact: true }).count(), 0);
    assert.equal(await page.getByRole("textbox", { name: "Command", exact: true }).count(), 0);
  }
  await page.getByRole("button", { name: "Hermes profile" }).click();
  assert.equal(await page.getByRole("link", { name: "Open Settings" }).count(), 0);
  await page.getByRole("button", { name: "Operator access" }).click();
  assert.equal(await page.getByRole("link", { name: "Open Manager" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Open workspace" }).count(), 0);
  await capture(page, "setup-only-deep-link");
});

test("Setup is centered when it fits and remains scrollable when the guide grows", async (t) => {
  const page = await open(t, wide, "setup-centered", "", {
    initialize: `(${installFixture.toString()})({host:"ready"})`, workspaceConnected: false,
  });
  await page.getByText("Node.js 24.22.3", { exact: true }).waitFor();
  const main = page.getByRole("main");
  const setup = page.locator("praxis-setup");
  const [viewport, guide] = await Promise.all([main.boundingBox(), setup.boundingBox()]);
  assert.ok(viewport && guide);
  assert.ok(Math.abs(guide.x + guide.width / 2 - viewport.x - viewport.width / 2) < 2,
    "Setup is centered across the window");
  assert.ok(Math.abs(guide.y + guide.height / 2 - viewport.y - viewport.height / 2) < 2,
    "Setup is centered between the title bar and the bottom of the window");
  await capture(page, "setup-centered");

  await page.setViewportSize({ width: 360, height: 480 });
  await page.getByRole("button", { name: "Hermes profile" }).click();
  await page.getByText("Prepare the Manager profile", { exact: true }).click();
  await page.getByText("Connect the named gateway", { exact: true }).click();
  await main.evaluate((node) => { node.scrollTop = 0; });
  const [narrowViewport, tallGuide] = await Promise.all([main.boundingBox(), setup.boundingBox()]);
  assert.ok(narrowViewport && tallGuide && tallGuide.height > narrowViewport.height);
  assert.ok(tallGuide.y >= narrowViewport.y, "the top of the tall guide stays reachable");
  const next = page.getByRole("button", { name: "Continue" });
  await next.scrollIntoViewIfNeeded();
  const button = await next.boundingBox();
  assert.ok(button && button.y + button.height <= narrowViewport.y + narrowViewport.height,
    "the last step action stays reachable by scrolling");
  await assertLayout(page);
});

test("Setup stays put after verification until the user opens the workspace, and returns on disconnect", async (t) => {
  const page = await open(t, wide, "setup-explicit-entry", "#/reports", {
    initialize: `(${installFixture.toString()})({host:"ready"})`,
    workspaceConnected: false,
  });
  await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor({ timeout: 3_000 });
  await page.getByRole("button", { name: "Operator access" }).click();
  await page.evaluate(() => window.setupFixture.setManagerConnection("unavailable"));
  await page.getByRole("button", { name: "Check connection", exact: true }).click();
  await page.getByText("The named Hermes Manager could not be verified.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open workspace" }).count(), 0);
  await page.evaluate(() => window.setupFixture.setManagerConnection("connected"));
  await page.getByRole("button", { name: "Check connection", exact: true }).click();
  const enter = page.getByRole("button", { name: "Open workspace", exact: true });
  await enter.waitFor();
  assert.equal(new URL(page.url()).hash, "#/reports");
  assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).count(), 0);
  await enter.click();
  await page.getByRole("heading", { name: "Manager", exact: true, level: 1 }).waitFor();
  assert.equal(new URL(page.url()).hash, "#/manager");

  await page.evaluate(() => window.setupFixture.setManagerConnection("unavailable"));
  await page.getByRole("heading", { name: "Setup", exact: true, level: 1 }).waitFor({ timeout: 5_000 });
  assert.equal(new URL(page.url()).hash, "#/manager");
  assert.equal(await page.getByRole("textbox", { name: "Command", exact: true }).count(), 0);

  await page.evaluate(() => window.setupFixture.setManagerConnection("connected"));
  await page.getByRole("button", { name: "Operator access" }).click();
  await page.getByRole("button", { name: "Check connection", exact: true }).click();
  await enter.click();
  await page.getByRole("heading", { name: "Manager", exact: true, level: 1 }).waitFor();
});

for (const environment of [
  { os: "windows", architecture: "x64", hostDirectory: "C:\\Program Files\\Praxis\\host", label: "Windows", node: "bin\\node.exe" },
  { os: "linux", architecture: "x64", hostDirectory: "/usr/lib/Praxis/host", label: "Linux", node: "bin/node" },
  { os: "macos", architecture: "arm64", hostDirectory: "/Applications/Praxis.app/Contents/Resources/host", label: "macOS", node: "bin/node" },
]) {
  test(`Setup detects ${environment.label} and offers its native Manager profile installer`, async (t) => {
    const nativeEnvironment = environment.os === "windows"
      ? { ...environment, hostDirectory: "\\\\?\\" + environment.hostDirectory } : environment;
    const page = await open(t, narrow, `setup-${environment.os}`, "#/setup", {
      workspaceConnected: false,
      initialize: { content: `(${installFixture.toString()})(${JSON.stringify({ environment: nativeEnvironment })})` },
    });
    await page.getByRole("button", { name: "Hermes profile" }).click();
    await page.getByText(`Praxis detected ${environment.label} (${environment.architecture}).`, { exact: true }).waitFor({ timeout: 3_000 });
    await page.getByText("Prepare the Manager profile", { exact: true }).click();
    const command = page.locator("pre").filter({ hasText: "install-hermes-manager.mjs" });
    const text = await command.innerText();
    assert.ok(text.includes(environment.hostDirectory));
    assert.ok(text.includes(environment.node));
    assert.equal(text.startsWith("& "), environment.os === "windows");
    assert.equal(text.includes("\\\\?\\"), false);
    await assertLayout(page);
  });
}

function reviewSetup(action) {
  const request = { submissionId: "1b927590-9f8c-4368-8fe1-34df538b23f5", actor: "operator",
    workspaceId: null, status: "pending", action, expiresAt: Date.now() + 600000 };
  const ops = window.reviews = [];
  const original = window.__TAURI_INTERNALS__.invoke;
  window.catalogChecks = window.signInPolls = 0;
  window.__TAURI_INTERNALS__.invoke = async (command, args) => {
    if (command === "review_desktop_request") {
      const input = args.operation;
      if (input.kind === "list") return { items: request.status === "pending" ? [request] : [] };
      ops.push(input.kind === "finish" ? input.outcome : input.kind);
      if (input.kind === "begin") request.status = "running";
      if (input.kind === "finish") {
        request.status = ["failed", "cancelled", "interrupted"].includes(input.outcome) ? input.outcome : "completed";
        request.outcome = input.outcome;
      }
      return { ...request };
    }
    if (command === "setup_model_catalog") window.catalogChecks++;
    if (command === "setup_codex_sign_in" && args.request.action === "status") {
      if (++window.signInPolls === 1) throw { code: "unavailable", message: "Sign-in check interrupted." };
      if (window.signInPolls === 2) throw Error("Transport interrupted");
    }
    return original(command, args);
  };
}

async function startReview(t, action) {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true };
  const page = await open(t, wide, action, "#/setup", {
    initialize: `(${installFixture})(${JSON.stringify({ host: "ready", inventory })}); (${reviewSetup})(${JSON.stringify(action)})`,
    workspaceConnected: false,
  });
  await page.locator("praxis-desktop-request").getByRole("button", { name: "Open Setup" }).click({ timeout: 5000 });
  return page;
}

test("desktop request waits for Refresh models rather than a background provider read", async t => {
  const page = await startReview(t, "setup_model_catalog");
  await page.getByLabel("Provider for both profiles").selectOption("anthropic");
  await page.waitForFunction(() => window.catalogChecks > 0, undefined, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.reviews), []);
  await page.getByRole("button", { name: "Refresh models" }).click();
  await page.waitForFunction(() => window.reviews.length === 2, undefined, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.reviews), ["begin", "live"]);
});

test("desktop request keeps a pending sign-in alive through two transient poll failures", async t => {
  const page = await startReview(t, "setup_codex_sign_in");
  await page.getByLabel("Provider for both profiles").selectOption("hermesCodex");
  await page.getByRole("button", { name: "Sign in with ChatGPT", exact: true }).click({ timeout: 5000 });
  await page.waitForFunction(() => window.signInPolls >= 3, undefined, { timeout: 12000 });
  assert.deepEqual(await page.evaluate(() => window.reviews), ["begin"]);
  await page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
  await page.waitForFunction(() => window.reviews.length === 2, undefined, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.reviews), ["begin", "cancelled"]);
});

function focused(locator) {
  return locator.evaluate((node) => node === document.activeElement);
}

async function assertLayout(page) {
  const main = page.getByRole("main");
  assert.equal(await main.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
}

test("a browser without the native bridge shows only Setup", async (t) => {
  const page = await open(t, wide, "setup-browser-unavailable", "#/manager", { workspaceConnected: false });
  await page.getByRole("heading", { name: "Setup", level: 1 }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Menu" }).count(), 0);
  await page.getByText("Open the Praxis desktop app to check the local host.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry local host" }).count(), 0);
  await capture(page, "setup-browser-unavailable");
});

for (const viewport of [wide, narrow]) {
  test(`Setup guides host recovery and verifies the connection at ${viewport.width} × ${viewport.height}`, async (t) => {
    const page = await open(t, viewport, `setup-keyboard-${viewport.width}`, "", {
      initialize: installFixture, workspaceConnected: false,
    });
    await page.getByRole("button", { name: "Open Setup", exact: true }).click();
    await page.getByRole("heading", { name: "Setup", level: 1 }).waitFor();
    const guide = page.getByRole("region", { name: "Check the local Praxis host" });
    const status = guide.getByRole("status");
    const steps = page.getByRole("navigation", { name: "Setup steps" });
    await status.getByText("Starting the local Praxis host.", { exact: true }).waitFor();
    assert.equal(await steps.getByRole("button", { name: "Local host" }).getAttribute("aria-current"), "step");
    await page.evaluate(() => window.setupFixture.failHost());
    await status.getByText("The local Praxis host resources are missing.", { exact: true }).waitFor();
    await guide.getByText("Check the desktop installation, then retry the local host.").waitFor();
    await assertLayout(page);
    await capture(page, `setup-host-missing-${viewport.width}`);
    await guide.getByRole("button", { name: "Retry local host" }).press("Enter");
    await status.getByText("Node.js 24.22.3", { exact: true }).waitFor();
    assert.equal(await focused(status), true);
    assert.deepEqual(await page.evaluate(() => window.setupFixture.requests()), { retries: 1, unlocks: 0 });
    await capture(page, `setup-host-ready-${viewport.width}`);

    const next = page.getByRole("button", { name: "Continue" });
    await next.press("Enter");
    const profile = page.getByRole("heading", { name: "Connect a named Hermes profile" });
    await profile.waitFor();
    assert.equal(await focused(profile), true);
    assert.equal(await steps.getByRole("button", { name: "Hermes profile" }).getAttribute("aria-current"), "step");
    const name = page.getByLabel("Manager profile name");
    await name.fill("praxis-test-manager");
    await page.getByRole("button", { name: "Save profile" }).click();
    await page.getByText("Profile saved. Continue to verify the connection.").waitFor();
    assert.deepEqual(await page.evaluate(() => window.setupFixture.settings()), {
      manager: { profile: "praxis-test-manager", runtime: "hermes", model: null }, display: { autoPresent: true },
    });
    await page.getByText("Prepare the Manager profile", { exact: true }).press("Enter");
    await page.getByText(/\/usr\/lib\/Praxis\/host\/setup\/install-hermes-manager\.mjs/).waitFor();
    await page.getByText("Connect the named gateway", { exact: true }).press("Enter");
    await page.getByText("PRAXIS_HERMES_ORIGIN", { exact: true }).waitFor();
    assert.equal(await page.getByText("PRAXIS_MCP_CONFIG_FILE", { exact: true }).count(), 1,
      "the guide identifies the authority file required by the configured local host");
    assert.match(await page.getByRole("link", { name: "Axiom v1.0.0", exact: true }).getAttribute("href"), /Axiom\/releases\/tag\/v1\.0\.0$/);
    await assertLayout(page);
    await capture(page, `setup-profile-${viewport.width}`);
    await next.press("Enter");
    const access = page.getByRole("heading", { name: "Verify the Manager connection" });
    await access.waitFor();
    assert.equal(await focused(access), true);
    assert.equal(await page.getByRole("main").locator("input").count(), 0);
    await page.getByText("PRAXIS_OPERATOR_TOKEN_DIGEST", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Back", exact: true }).press("Enter");
    await profile.waitFor();
    await steps.getByRole("button", { name: "Operator access" }).press("Enter");
    await access.waitFor();
    await capture(page, `setup-operator-${viewport.width}`);
    await page.getByRole("button", { name: "Check connection", exact: true }).press("Enter");
    await page.getByText("Configure the named Hermes Manager and local operator access.", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.setupFixture.requests()), { retries: 1, unlocks: 0 });
  });
}

test("Windows Setup keeps worker runtime staging separate from an existing connection", async (t) => {
  const inventory = { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true,
    hermesWorkerRuntime: { status: "unavailable" } };
  const existing = await open(t, wide, "setup-stage-worker-runtime", "", {
    initialize: installFixture, workspaceConnected: false, initializeArg: {
      inventory: { ...inventory, managerReady: true, workerReady: true, localAccessReady: true, provider: "ready" },
      host: "ready",
    },
  });
  await existing.getByText("Hermes Agent 0.23.5 is ready.").waitFor();
  await existing.getByRole("button", { name: "Approve staging the worker runtime" }).click();
  await existing.getByText(/verified Hermes worker runtime is staged/).waitFor();
  assert.deepEqual(await existing.evaluate(() => window.setupFixture.setupRequest()), {
    approved: true, provider: null, agentImport: null, hermesWorkerRuntime: "stage",
  });
  assert.equal(await existing.getByRole("button", { name: "Go to workspace" }).count(), 0);

  const fresh = await open(t, wide, "setup-use-worker-runtime", "", {
    initialize: installFixture, workspaceConnected: false, initializeArg: { inventory, host: "ready" },
  });
  const choice = fresh.getByRole("checkbox", { name: "Use the verified Hermes worker runtime for this connection" });
  assert.equal(await choice.isChecked(), false);
  await choice.check();
  await fresh.getByRole("button", { name: "Approve and set up" }).click();
  assert.equal(await fresh.evaluate(() => window.setupFixture.setupRequest().hermesWorkerRuntime), "use");
});

test("Windows Setup identifies a retained worker runtime and offers review of the current stage", async (t) => {
  const directory = "D:/retained fixture runtime";
  const page = await open(t, wide, "setup-retained-worker-runtime", "", {
    initialize: installFixture, workspaceConnected: false, initializeArg: {
      inventory: { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true,
        hermesWorkerRuntime: { status: "retained", directory },
        managerReady: true, workerReady: true, localAccessReady: true, provider: "ready" },
      host: "ready",
    },
  });
  await page.getByText("The previously verified Hermes runtime was retained. Stage the current version before transfer.", { exact: true }).waitFor();
  await page.getByText(directory, { exact: true }).waitFor();
  const review = page.getByRole("button", { name: "Approve staging the worker runtime", exact: true });
  assert.equal(await review.isEnabled(), true);
  assert.equal(await page.getByText("The verified Hermes worker runtime is staged.", { exact: true }).count(), 0);
  await review.click();
  await page.getByText(/verified Hermes worker runtime is staged/).waitFor();
  assert.equal((await page.evaluate(() => window.setupFixture.setupRequest())).hermesWorkerRuntime, "stage");
});
test("Windows runtime storage shows available and peak space before signing off on the chosen volume", async (t) => {
  const site = "D:\\Praxis runtime files";
  const estimate = { directory: site, requiredBytes: "1100000000", temporaryPeakBytes: "1500000000" };
  const page = await open(t, wide, "setup-select-runtime-storage", "", {
    initialize: installFixture, workspaceConnected: false, initializeArg: {
      inventory: { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true,
        hermesWorkerRuntime: { status: "unavailable" }, managerReady: true, workerReady: true, localAccessReady: true, provider: "ready" },
      runtimeDestinations: [
        { ...estimate, availableBytes: "1000000000", approval: null },
        { ...estimate, availableBytes: "150000000000", approval: "signed-local-runtime-review" },
      ],
      host: "ready",
    },
  });
  const choose = page.getByRole("button", { name: "Choose runtime folder", exact: true });
  await choose.click();
  const review = page.getByRole("region", { name: "Review runtime storage" });
  await review.getByText("Choose a volume with enough space for the installation peak.").waitFor();
  assert.equal(await review.getByRole("button", { name: "Approve staging in this folder" }).count(), 0);
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 0);
  await choose.click();
  await review.getByText(site, { exact: true }).waitFor();
  await review.getByText("Available space", { exact: true }).waitFor();
  await review.getByText("Required runtime space", { exact: true }).waitFor();
  await review.getByText("Estimated peak during installation", { exact: true }).waitFor();
  await review.getByRole("button", { name: "Approve staging in this folder" }).click();
  await page.getByText(/verified Hermes worker runtime is staged/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest()), {
    approved: true, provider: null, agentImport: null, hermesWorkerRuntime: "stage", hermesWorkerDestination: "signed-local-runtime-review",
  });
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 1);
});

test("Setup binds the chosen local release archives to an independent destination approval", async (t) => {
  const directory = "D:\\Praxis runtime files";
  const archiveDirectory = "D:\\Verified Hermes release";
  const estimate = { directory, requiredBytes: "1100000000", temporaryPeakBytes: "1500000000", availableBytes: "150000000000" };
  const page = await open(t, wide, "setup-select-runtime-archives", "", {
    initialize: installFixture, workspaceConnected: false, initializeArg: {
      inventory: { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true,
        hermesWorkerRuntime: { status: "unavailable" }, managerReady: true, workerReady: true, localAccessReady: true, provider: "ready" },
      runtimeDestinations: [
        { ...estimate, approval: "signed-destination" }, null,
        { ...estimate, approval: "signed-target-with-archives", archiveDirectory, archiveFiles: ["hermes.tar.gz", "uv.zip", "python.tar.gz"] },
      ],
      host: "ready",
    },
  });
  const review = page.getByRole("region", { name: "Review runtime storage" });
  await page.getByRole("button", { name: "Choose runtime folder", exact: true }).click();
  await review.getByText(directory, { exact: true }).waitFor();
  await review.getByRole("button", { name: "Choose local release archives" }).click();
  await review.getByRole("button", { name: "Approve staging in this folder" }).waitFor();
  await review.getByRole("button", { name: "Choose local release archives" }).click();
  await review.getByText(archiveDirectory, { exact: true }).waitFor();
  await review.getByRole("list", { name: "Verified release archives" }).getByText("uv.zip").waitFor();
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 0);
  assert.deepEqual(await page.evaluate(() => window.setupFixture.runtimeArchiveApprovals), [null, "signed-destination", "signed-destination"]);
  await review.getByRole("button", { name: "Approve staging from these archives" }).click();
  await page.getByText(/verified Hermes worker runtime is staged/).waitFor();
  assert.equal(await page.evaluate(() => window.setupFixture.setupRequest().hermesWorkerDestination), "signed-target-with-archives");
});

test("Setup reviews and clears imports before ordinary approval", async (t) => {
  const agentImport = { id: "fixture-preview", choice: null, problem: null, sources: [
    { id: "codex", items: [
      { id: "writing", kind: "skill", name: "writing", targets: [{ id: "writing-manager", role: "manager", profile: "praxis-manager", status: "eligible", reason: null }] },
      { id: "notes", kind: "mcp", name: "notes", targets: [{ id: "notes-manager", role: "manager", profile: "praxis-manager", status: "eligible", reason: null }] },
    ] },
    { id: "claudeCode", items: [{ id: "shell", kind: "settings", name: "Command permissions", targets: [
      { id: "shell-manager", role: "manager", profile: "praxis-manager", status: "unsupported", reason: "Praxis manages command permissions." },
    ] }] },
  ] };
  const page = await open(t, wide, "setup-import-preview", "#/setup", {
    initialize: installFixture, workspaceConnected: false, initializeArg: {
      inventory: { ...onboardingInventory, agentImport }, host: "ready", deferSetup: true, persistAgentImport: true,
    },
  });
  const enable = page.getByRole("checkbox", { name: "Import existing agent setup" });
  const source = page.getByRole("checkbox", { name: "Codex CLI", exact: true });
  const writing = page.getByRole("checkbox", { name: "writing for praxis-manager" });
  const notes = page.getByRole("checkbox", { name: "notes for praxis-manager" });
  await enable.waitFor();
  assert.equal(await enable.isChecked(), true);
  assert.equal(await source.isChecked(), true);
  assert.equal(await writing.isChecked(), true);
  assert.equal(await notes.isChecked(), true);
  await page.getByText("Praxis manages command permissions.").waitFor();
  await writing.uncheck();
  assert.equal(await notes.isChecked(), true);
  await source.locator("..").locator("input:indeterminate").waitFor();
  await source.check();
  await page.locator('input[aria-label="writing for praxis-manager"]:checked').waitFor();
  await source.uncheck();
  await page.locator('input[aria-label="writing for praxis-manager"]:not(:checked)').waitFor();
  assert.equal(await notes.isChecked(), false);
  await enable.uncheck();
  await page.getByRole("button", { name: "Approve and set up" }).click();
  assert.deepEqual(await page.evaluate(() => window.setupFixture.setupRequest().agentImport),
    { id: "fixture-preview", enabled: false, selectedIds: [] });
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 1);
  await page.evaluate(() => window.setupFixture.finishSetup());
  await page.reload();
  await page.getByText("You chose to continue without importing.").waitFor();
  assert.equal(await enable.isChecked(), false);
  assert.equal(await enable.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 0);
});

test("Setup shows import results, separate authorization and retry after local setup completes", async (t) => {
  const agentImport = { id: "fixture-preview", choice: null, problem: null, sources: [
    { id: "codex", items: ["docs", "writing", "unchecked"].map((name) => ({
      id: name, name, kind: name === "docs" ? "mcp" : "skill",
      targets: [{ id: name + "-manager", role: "manager", profile: "praxis-manager", status: "eligible", reason: null }],
    })) },
  ] };
  const importReceipt = { id: "fixture-preview", items: [
    { id: "docs-manager", name: "docs", role: "manager", kind: "mcp", status: "applied", message: null, authorization: "oauth" },
    { id: "writing-manager", name: "writing", role: "manager", kind: "skill", status: "conflict",
      message: "A skill with this name already exists. Review the local copy and retry.", authorization: null },
  ] };
  const page = await open(t, wide, "setup-import-results", "#/setup", {
    initialize: installFixture, workspaceConnected: false, initializeArg: {
      inventory: { ...onboardingInventory, agentImport, hermesVersion: "0.23.5", hermesReady: true },
      host: "ready", importReceipt,
    },
  });
  await page.getByRole("checkbox", { name: "unchecked for praxis-manager" }).uncheck();
  await page.getByRole("button", { name: "Approve and set up" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("heading", { name: "Agent import results" }).waitFor();
  await dialog.getByText("hermes mcp login docs", { exact: true }).waitFor();
  await dialog.getByText("A skill with this name already exists. Review the local copy and retry.").waitFor();
  await dialog.getByRole("listitem").filter({ hasText: /unchecked.*Skipped/ }).waitFor();
  await dialog.getByRole("button", { name: "Go to workspace" }).waitFor();
  const summary = dialog.locator("[data-severity=warning]");
  await summary.getByText("Manager and worker connected", { exact: true }).waitFor();
  assert.match(await dialog.innerText(), /1 import needs review.*1 connection needs authorization/i);
  assert.doesNotMatch(await dialog.innerText(), /success/i);
  await capture(page, "setup-import-results");
  await page.setViewportSize(narrow);
  assert.equal(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
  for (const action of ["Go to workspace", "Back to Setup"]) {
    assert.ok(await dialog.getByRole("button", { name: action }).evaluate(button => {
      const rect = button.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && button.contains(document.elementFromPoint(
        rect.x + rect.width * 0.5, rect.y + rect.height * 0.5));
    }), action + " is visible and reachable without moving the results");
  }
  assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 1);
  await capture(page, "setup-import-results-narrow");
  const details = dialog.getByRole("region", { name: "Agent import results" });
  await dialog.getByRole("button", { name: "Go to workspace" }).focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await focused(details));
  await page.keyboard.press("End");
  await page.waitForFunction(() => {
    const results = document.querySelector("dialog .setup-import-results");
    const last = results.querySelector("li:last-child").getBoundingClientRect();
    return last.bottom <= results.parentElement.getBoundingClientRect().bottom;
  });
  await page.keyboard.press("Tab");
  assert.ok(await focused(dialog.getByRole("button", { name: "Go to workspace" })));
  await page.keyboard.press("Tab");
  assert.ok(await dialog.getByRole("button", { name: "Back to Setup" }).evaluate(b => b === document.activeElement));
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Agent import results" }).waitFor();
  await page.getByRole("button", { name: "Retry import" }).click();
  await page.waitForFunction(() => window.setupFixture.setupCount === 2);
});

for (const [scenario, results, summary, retry] of [
  ["skips", [["applied"], ["skipped"], ["unchanged"]], /Success/, false],
  ["authorization", [["applied", "oauth"], ["unchanged", "credentials"]], /2 connections need authorization/, false],
  ["retry", [["partial"], ["failed", "oauth"]], /2 imports need review/, true],
]) {
  test("Setup shows import results for " + scenario + " without repeating setup", async (t) => {
    const items = results.map(([status, authorization], index) => ({
      id: "server-" + index, name: "server-" + index, kind: "mcp", status, role: "manager",
      authorization: authorization ?? null, message: null,
    }));
    const page = await open(t, narrow, "setup-import-" + scenario, "#/setup", {
      initialize: installFixture, workspaceConnected: false, initializeArg: {
        inventory: { ...onboardingInventory, hermesVersion: "0.23.5", hermesReady: true },
        host: "ready", importReceipt: { id: "import-results", items },
      },
    });
    await page.getByRole("button", { name: "Approve and set up" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "Agent import results" }).waitFor();
    assert.match(await dialog.innerText(), summary);
    assert.equal(await dialog.getByRole("button", { name: "Back to Setup" }).count(), Number(retry));
    if (scenario === "authorization") {
      await dialog.getByText(/Add credentials for this server/).waitFor();
      assert.doesNotMatch(await dialog.innerText(), /Success|needs review/i);
    } else {
      assert.doesNotMatch(await dialog.innerText(), /authorization|mcp login/i);
    }
    await dialog.getByRole("button", { name: "Go to workspace" }).press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.setupFixture.setupCount), 1);
  });
}
