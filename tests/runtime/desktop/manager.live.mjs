import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { defaultSettings, updateSettings } from "@praxis/settings";
import { OperationalStore } from "@praxis/state";
import { desktopPackageRoot, enter, eventually, startDesktop } from "./fixture.mjs";
import { until } from "../hermes/fixture.mjs";
import { startNamedHermesFixture } from "../hermes/named-fixture.mjs";

const longTail = "Bounded output from an earlier native worker.";
const workerText = "The independent native worker is still running.";
const pagedWorkerText = "The twenty-first worker completed on the third Overview page.";
const reply = "The named manager identified the scoped task.";
const firstPrompt = "Show the scoped work.";
const secondPrompt = "Respect the saved presentation preference.";
const freshPrompt = "Start this separate conversation.";
const followUp = "Continue the separate conversation.";
const reopenedPrompt = "Continue after reopening Praxis.";
const freshReply = "Fresh Manager reply.";
const followUpReply = "Follow-up on the fresh conversation.";
const reopenedReply = "Continued the reopened conversation.";
const feedback = 'praxis-command-bar [role="status"]';
const digest = (text) => createHash("sha256").update(text).digest("hex");
const profile = "praxis-desktop-fixture-manager";

test("packaged Manager reconnects real named Hermes output and Overview restores real workers", {
  timeout: 120_000,
}, async (t) => {
  const packagePath = process.env.PRAXIS_DESKTOP_DEB;
  assert.ok(packagePath && isAbsolute(packagePath), "Set PRAXIS_DESKTOP_DEB to the packaged desktop artifact.");
  const directory = await mkdtemp(join(tmpdir(), "praxis-desktop-manager-"));
  let desktop;
  let releaseWorker;
  let releaseManager;
  const workerHold = new Promise((resolve) => { releaseWorker = resolve; });
  const managerHold = new Promise((resolve) => { releaseManager = resolve; });
  const store = new OperationalStore(join(directory, "state.sqlite"));
  t.after(async () => {
    releaseWorker();
    releaseManager();
    await desktop?.close();
    store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  const installed = desktopPackageRoot(packagePath, directory);
  const binary = join(installed, "usr/bin/praxis-desktop");
  const task = (key, title) => ({ schemaVersion: 1, id: `task_${key}`, title });
  const workers = [
    task("desktop_worker", "Desktop fixture worker"),
    task("desktop_completed", "Completed fixture worker"),
    ...Array.from({ length: 19 }, (_, index) => task("desktop_filler_" + index, "Registered paging fixture " + index)),
    task("desktop_page_three", "Third-page fixture worker"),
  ].map((task) => ({
    task,
    session: { schemaVersion: 1, taskId: task.id, id: task.id.replace("task_", "session_") },
  }));
  const pagedWorker = workers.at(-1);
  const foreign = task("outside_grant", "Private fixture task outside the manager grant");
  store.recordTask(foreign);
  for (const { task, session } of workers) {
    store.recordTask(task);
    store.recordSession(session);
  }
  const footer = [
    `[[praxis:task:${workers[0].task.id}]]`, `[[praxis:session:${workers[0].session.id}]]`,
    `[[praxis:task:${foreign.id}]]`, "[[praxis:task:task_missing_fixture]]",
  ].join("\n");
  let managerCalls = 0;
  const context = new Map();
  const { runtime, origin, apiKey } = await startNamedHermesFixture(t, profile, (call) => {
    if (!call.tools?.length) return { message: { role: "assistant", content: "Fixture title" } };
    const prompt = call.messages.findLast(({ role }) => role === "user")?.content;
    if (prompt === workers[0].task.title) {
      return { message: { role: "assistant", content: workerText }, holdAfterMessage: workerHold };
    }
    if (prompt === workers[1].task.title) {
      const lines = Array.from({ length: 500 }, (_, index) => `Native fixture output line ${index} with its own sequence.\n`);
      return { message: { role: "assistant", content: lines.join("") + longTail } };
    }
    if (prompt === pagedWorker.task.title) {
      return { message: { role: "assistant", content: pagedWorkerText } };
    }
    if (prompt === firstPrompt) {
      managerCalls++;
      return { message: { role: "assistant", content: `${reply}\n\n${footer}` }, holdAfterMessage: managerHold };
    }
    context.set(prompt, call.messages.filter(({ role }) => role === "user").map(({ content }) => content));
    const responses = {
      [freshPrompt]: freshReply,
      [followUp]: followUpReply,
      [reopenedPrompt]: reopenedReply,
    };
    return { message: { role: "assistant", content: responses[prompt] ?? `Presentation preference observed.\n\n${footer}` } };
  });
  const completed = await runtime.createAssignment(workers[1].session, workers[1].task.title);
  await until(async () => {
    const { status } = await runtime.inspectAssignment(completed);
    assert.ok(!["failed", "interrupted", "stopped", "unknown"].includes(status), `Fixture worker reported ${status}.`);
    return status === "completed";
  }, "Completed worker never settled.");
  const last = await runtime.createAssignment(pagedWorker.session, pagedWorker.task.title);
  await until(async () => (await runtime.inspectAssignment(last)).status === "completed", "Third-page worker never settled.");
  const active = await runtime.createAssignment(workers[0].session, workers[0].task.title);
  // Native history contains only settled assignments. Unbacked bindings require attention.
  const fillers = [];
  for (const { task, session } of workers.slice(2, -1)) {
    const assignment = await runtime.createAssignment(session, task.title);
    await until(async () => (await runtime.inspectAssignment(assignment)).status === "completed",
      "A native History fixture did not settle.");
    fillers.push(assignment);
  }
  const assignments = [active, completed, ...fillers, last];
  await until(async () => (await runtime.inspectAssignment(active)).status === "running", "Active worker never started.");

  const principalId = "principal_desktop_manager";
  const authority = join(directory, "authority.json");
  const settings = join(directory, "settings.json");
  const operator = randomBytes(32).toString("base64url");
  await writeFile(settings, JSON.stringify({
    ...defaultSettings(), manager: { ...defaultSettings().manager, profile },
  }), { mode: 0o600 });
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database: join(directory, "state.sqlite"),
    grants: [{
      principalId, tokenDigest: digest(randomBytes(32).toString("base64url")),
      taskIds: workers.map(({ task }) => task.id),
      sessions: workers.map(({ session }, index) => ({
        sessionId: session.id, assignment: assignments[index], canReport: false,
      })),
      actionKinds: [],
    }],
  }), { mode: 0o600 });
  const environment = {
    PRAXIS_CONFIG_FILE: settings, PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_OPERATOR_TOKEN_DIGEST: digest(operator), PRAXIS_HERMES_ORIGIN: origin,
    PRAXIS_HERMES_API_KEY: apiKey, PRAXIS_OVERVIEW_MANAGER_PRINCIPAL_ID: principalId,
    XDG_DATA_HOME: join(directory, "data"), XDG_CONFIG_HOME: join(directory, "config"),
    XDG_CACHE_HOME: join(directory, "cache"),
  };
  const evidence = process.env.PRAXIS_DESKTOP_EVIDENCE_DIR;
  if (evidence) await mkdir(evidence, { recursive: true });
  const open = async () => {
    desktop = await startDesktop(binary, { environment });
    assert.equal((await desktop.handles()).length, 1);
    await desktop.waitForManagerEntry();
    assert.equal(await desktop.execute("return getComputedStyle(document.querySelector('praxis-shell')).display"), "grid");
  };
  const command = async (value) => {
    const field = await desktop.element('[aria-label="Command"]');
    await field.click();
    await field.clear();
    await field.type(value + enter);
  };
  const unlock = async (name) => {
    const form = `form[aria-label="Open ${name}"]`;
    const credential = await desktop.element(`${form} input[type="password"]`);
    await credential.type(operator);
    await (await desktop.element(`${form} button[type="submit"]`)).click();
  };
  const visible = (selector) => desktop.execute("return !!document.querySelector(arguments[0])?.getClientRects().length", selector);
  const containing = (selector, value) => desktop.execute(
    "return Array.from(document.querySelectorAll(arguments[0])).some(node => node.textContent.includes(arguments[1]))",
    selector, value,
  );

  const waitForManagerIdle = () => eventually(() => desktop.execute(
    'return document.querySelector("[role=log]")?.getAttribute("aria-busy") === "false" && document.querySelector(".connection [role=status]")?.textContent === ""',
  ), "The Manager turn did not settle.");

  await open();
  assert.equal(await visible('form[aria-label="Open Manager"]'), true, "The packaged named Manager exposes operator access.");
  await command("/help");
  await desktop.waitForText(feedback, /\/reset/);
  const field = await desktop.element('[aria-label="Command"]');
  await field.click();
  await field.type("/res");
  await desktop.waitForText('[role="option"]#command-reset', /Start a fresh Manager conversation/);
  await (await desktop.element('[role="option"]#command-reset')).click();
  await desktop.waitForText(feedback, "Open Manager with the operator token before resetting.");

  await unlock("Manager");
  await eventually(() => visible("#manager-context-toggle"), "Manager did not authorize.");
  await command(firstPrompt);
  await eventually(() => containing('[role="log"] li', reply), "Manager did not stream native output.");
  assert.equal(managerCalls, 1);
  await desktop.waitForText("#manager-reply-status", /Manager is still replying/);
  assert.equal(await desktop.execute('return document.querySelector("[role=log]")?.getAttribute("aria-busy")'), "true");
  await command("/reset");
  await desktop.waitForText(feedback, "Wait for the current Manager turn to settle before resetting.");

  await command("/o");
  await desktop.waitForText("h1", "Overview");
  await unlock("Overview");
  await eventually(() => containing(".session-pane", workerText), "The live worker output was not displayed.");
  assert.equal((await runtime.inspectAssignment(assignments[0])).status, "running");
  const live = `.session-pane[data-session-id="${workers[0].session.id}"]`;
  await (await desktop.element(`${live} button[aria-expanded]`)).click();
  const history = 'nav[aria-label="Session views"] button:last-child';
  await desktop.waitForText(history, /History\s*21/);
  await (await desktop.element(history)).click();
  await eventually(() => containing(".session-pane", longTail), "Bounded completed worker output was not displayed.");
  await eventually(() => containing(".session-pane", "Earlier output omitted."), "The replay window did not expose truncation.");
  const finished = `.session-pane[data-session-id="${workers[1].session.id}"]`;
  assert.ok(await desktop.execute("return document.querySelector(arguments[0] + ' pre').textContent.length <= 16408", finished));
  assert.equal(await visible(live), false);
  assert.equal(await desktop.execute('return document.querySelectorAll(".session-pane button[aria-expanded=true]").length'), 0);
  await (await desktop.element(`${finished} button[aria-expanded]`)).click();
  assert.equal(await desktop.execute('return document.querySelectorAll(".session-pane button[aria-expanded=true]").length'), 1);
  await eventually(() => containing(finished, "Input tokens"), "Reported native usage was not shown.");
  const motion = await desktop.execute("return { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, animation: getComputedStyle(document.querySelector('praxis-overview')).animationName };");
  if (motion.reduced) assert.equal(motion.animation, "none");
  else assert.match(motion.animation, /overview-enter$/);
  if (evidence) await desktop.screenshot(join(evidence, "overview-live-workers.png"));

  const pager = 'nav[aria-label="Overview pages"]';
  const position = `${pager} [aria-live]`;
  const previous = `${pager} [data-page-step="previous"]`;
  const next = `${pager} [data-page-step="next"]`;
  const disabled = (selector) => desktop.execute(
    "return document.querySelector(arguments[0]).getAttribute('aria-disabled') === 'true';", selector,
  );
  const displayedSessions = () => desktop.execute(
    "return Array.from(document.querySelectorAll('.session-pane'), pane => pane.dataset.sessionId);",
  );
  const keyboardStep = async (selector) => {
    await desktop.execute("document.querySelector(arguments[0]).focus();", selector);
    await (await desktop.element(selector)).type(enter);
  };
  await desktop.waitForText(position, "Page 1 of 3");
  assert.deepEqual(await displayedSessions(), workers.slice(1, 11).map(({ session }) => session.id));
  assert.equal(await disabled(previous), true);
  await desktop.resize(360, 620);
  await eventually(() => desktop.execute("return innerWidth >= 360 && innerWidth <= 390;"), "Overview did not reflow to a narrow window.");
  const jump = pager + " #overview-page";
  await (await desktop.element(jump)).type("3" + enter);
  await desktop.waitForText(position, "Page 3 of 3");
  assert.equal(await desktop.execute("return document.activeElement.matches(arguments[0]);", jump), true);
  await eventually(() => containing(".session-pane", pagedWorkerText), "Third-page native output was not displayed.");
  assert.deepEqual(await displayedSessions(), [pagedWorker.session.id]);
  assert.equal(await disabled(next), true);
  assert.equal(await desktop.execute(
    "const main = document.querySelector('main'); return main.scrollWidth <= main.clientWidth;",
  ), true);
  assert.equal(await desktop.execute('return document.querySelectorAll(".session-pane button[aria-expanded=true]").length'), 0);
  const viewport = await desktop.execute("return [innerWidth, innerHeight];");
  if (evidence) await desktop.screenshot(join(evidence, "overview-jump-webkit.png"));
  await keyboardStep(previous);
  await desktop.waitForText(position, "Page 2 of 3");
  assert.deepEqual(await displayedSessions(), workers.slice(11, 21).map(({ session }) => session.id));
  assert.equal(await desktop.execute("return document.activeElement.matches(arguments[0]);", previous), true);
  if (evidence) await desktop.screenshot(join(evidence, "overview-page-two-webkit.png"));
  await keyboardStep(next);
  await desktop.waitForText(position, "Page 3 of 3");
  assert.equal(await disabled(next), true);
  assert.equal(await desktop.execute("return document.activeElement.matches(arguments[0]);", next), true);
  await (await desktop.element(jump)).type("1" + enter);
  await desktop.waitForText(position, "Page 1 of 3");
  assert.deepEqual(await displayedSessions(), workers.slice(1, 11).map(({ session }) => session.id));
  assert.equal(await disabled(previous), true);
  assert.equal(await desktop.execute("return document.activeElement.matches(arguments[0]);", jump), true);
  await desktop.resize(1120, 760);
  t.diagnostic(`Native Overview jumped directly to worker 21 and returned with focus at ${viewport.join(" × ")} in WebKit (${desktop.capabilities.browserVersion}).`);

  await command("/m");
  await desktop.element("#manager-context-toggle");
  await (await desktop.element("#manager-context-toggle")).click();
  await (await desktop.element("#manager-operations-link")).click();
  await (await desktop.element("#manager-lock")).click();
  await unlock("Manager");
  await (await desktop.element("#manager-reconnect")).click();
  await eventually(() => containing('[role="log"] li', reply), "Reconnect lost output.");
  releaseManager();
  const related = '[aria-label="Related work"]';
  const selectors = `${related} button[aria-expanded]`;
  const panel = `${related} article`;
  await eventually(() => visible(panel), "Scoped cards did not automatically open.");
  assert.equal(managerCalls, 1, "The same turn was not submitted twice.");
  assert.equal(await containing(related, foreign.title), false);
  const labels = await desktop.execute(
    "return Array.from(document.querySelectorAll(arguments[0]), button => button.textContent.trim())", selectors,
  );
  assert.equal(labels[0], workers[0].task.title);
  assert.match(labels[1], /Worker session/);
  assert.deepEqual(labels.slice(2), ["Task unavailable", "Task unavailable"]);
  assert.equal(await containing(panel, workers[0].task.id), true);
  if (evidence) await desktop.screenshot(join(evidence, "manager-scoped-cards.png"));

  await (await desktop.element(`${selectors}:nth-child(2)`)).click();
  await eventually(() => containing(panel, workers[0].session.id), "Worker session details did not open.");
  await (await desktop.element(`${selectors}:nth-child(3)`)).click();
  await eventually(() => containing(panel, "Task unavailable"), "The denied task did not show its unavailable state.");
  assert.equal(await containing(panel, foreign.id), false);
  if (evidence) await desktop.screenshot(join(evidence, "manager-unavailable-card.png"));
  await (await desktop.element(`${selectors}:first-child`)).click();
  await (await desktop.element(`${panel} button.dismiss`)).click();
  assert.equal(await visible(panel), false);
  assert.equal(await containing(selectors, workers[0].task.title), false);

  await updateSettings(settings, (value) => ({ ...value, display: { ...value.display, autoPresent: false } }));
  await command(secondPrompt);
  await eventually(() => containing('[role="log"] li', "Presentation preference observed."), "The next turn did not render.");
  assert.equal(await desktop.execute(
    'return Array.from(document.querySelectorAll("[role=log] li")).at(-1).querySelectorAll(arguments[0]).length', related,
  ), 0);

  const previousSession = { schemaVersion: 1, id: "session_foreground_manager", taskId: "task_foreground_manager" };
  await eventually(async () => (await runtime.readTurnHistory(previousSession))
    .some(({ text }) => text === secondPrompt), "The second Manager turn did not reach native history.");
  await waitForManagerIdle();
  assert.ok(context.get(secondPrompt)?.includes(firstPrompt), "The earlier native turn was in context before reset.");
  assert.equal(await visible("[role=log]"), true);
  assert.equal(await visible(related), true);
  const checkTurnUsage = async expected => {
    await (await desktop.element("#manager-context-toggle")).click();
    await desktop.waitForText("#manager-context-panel dd", expected);
    await (await desktop.element("#manager-context-toggle")).click();
  };
  await checkTurnUsage(/\d+ input.*\d+ output/);
  await command("/reset");
  await desktop.waitForText(feedback, "Started a fresh Manager conversation.");
  assert.equal(await visible("[role=log]"), false);
  assert.equal(await visible(related), false);
  await checkTurnUsage("No token counts reported");
  assert.ok((await runtime.readTurnHistory(previousSession)).some(({ text }) => text === firstPrompt),
    "Reset preserved the previous Hermes transcript.");
  assert.equal((await runtime.inspectAssignment(assignments[0])).status, "running");

  await command(freshPrompt);
  await eventually(() => containing('[role="log"] li', freshReply), "Fresh reply did not render.");
  await waitForManagerIdle();
  await command(followUp);
  await eventually(() => containing('[role="log"] li', followUpReply), "The fresh conversation did not continue.");
  await waitForManagerIdle();
  assert.ok(context.get(freshPrompt)?.includes(freshPrompt));
  assert.ok(!context.get(freshPrompt).includes(firstPrompt));
  assert.ok(!context.get(freshPrompt).includes(secondPrompt));
  assert.ok(context.get(followUp)?.includes(freshPrompt));

  await desktop.close();
  desktop = undefined;
  assert.equal((await runtime.inspectAssignment(assignments[0])).status, "running");
  await open();
  await unlock("Manager");
  await eventually(() => containing('[role="log"] li', followUpReply), "Reopening did not recover the new Manager transcript.");
  assert.equal(await containing('[role="log"] li', reply), false);
  assert.equal(await containing('[role="log"] li', freshReply), true);
  await command(reopenedPrompt);
  await eventually(() => containing('[role="log"] li', reopenedReply), "Reopened conversation did not continue.");
  assert.ok(context.get(reopenedPrompt)?.includes(freshPrompt));
  assert.ok(context.get(reopenedPrompt)?.includes(followUp));
  assert.ok(!context.get(reopenedPrompt).includes(firstPrompt));
  await command("/o");
  await desktop.waitForText("h1", "Overview");
  await unlock("Overview");
  await eventually(() => containing(".session-pane", workerText), "Reopening did not reconnect the worker output.");
  assert.equal(managerCalls, 1);
  t.diagnostic("Native named Manager streamed and reconnected one turn, verified reset through the WebView, preserved its old transcript and worker, and continued a fresh named Hermes conversation across desktop and host reopen.");
});
