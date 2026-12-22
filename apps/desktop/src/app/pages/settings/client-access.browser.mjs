import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBrowserSuite } from "../../../libs/shell/desktop-browser-fixture.mjs";

const { open, capture } = desktopBrowserSuite();
const narrow = { width: 360, height: 620 };
const wide = { width: 1280, height: 800 };

function installClients({ existing = false, conflict = false } = {}) {
  const workspaceId = "workspace_12345678-9abc-4def-8123-456789abcdef";
  const first = { workspaceId, name: "Planner", code: "914dcde1", id: "00000000-0000-4000-8000-000000000001",
    requested: ["execute", "read"], status: "pending", permissions: [], expiresAt: 0, used: 0, maxRequests: 0, version: 1 };
  const clients = [{ ...first, ...(existing && { status: "granted", version: 2, permissions: ["read"],
    expiresAt: Date.now() + 3600000, maxRequests: 3, used: 1 }) },
    { ...first, id: "00000000-0000-4000-8000-000000000002", name: "Reviewer", code: "5678abcd", requested: ["approve", "read"],
      version: 3, status: "granted", permissions: ["approve", "read"], expiresAt: Date.now() + 1000000, maxRequests: 5 }];
  const decisions = [];
  const selected = { id: workspaceId, name: "Praxis test", root: "/private/example", rootStatus: "ready",
    kind: "software", mode: "standard", locations: {}, onboarding: { discovery: "waiting", managerInit: "unavailable" } };
  window.state = { clients, decisions, selected, conflict, unavailable: false };
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" } },
    async invoke(command, args) {
      switch (command) {
        case "host_status": return { stage: "ready", nodeVersion: "24.22.3", managerConnection: "connected", deviceOperator: true };
        case "read_workspace_registry":
        case "unlock_workspace_registry":
          return structuredClone({ defaultRoot: "", selected, workspaces: [selected] });
        case "plugin:window|is_maximized": return false;
        case "review_desktop_request": return { items: [] };
        case "review_mcp_clients": {
          const op = args.operation;
          if (window.state.unavailable) throw { code: "unavailable", message: "/private/failure" };
          if (op.workspaceId !== selected.id) throw { code: "denied", message: "workspace" };
          if (op.kind === "list") return structuredClone({ clients, audit: [] });
          if (op.kind !== "update") throw new Error("unexpected operation");
          decisions.push(structuredClone(op));
          const client = clients.find(item => item.id === op.clientId);
          if (window.state.conflict || op.version !== client.version) {
            client.version += 1;
            window.state.conflict = false;
            throw { code: "conflict", message: "changed" };
          }
          Object.assign(client, op.grant ?? { permissions: [], expiresAt: 0, maxRequests: 0 },
            { used: 0, status: op.grant ? "granted" : "revoked", version: op.version + 1 });
          return { client: structuredClone(client) };
        }
        default: throw { code: "unavailable", message: "No fixture" };
      }
    },
  };
}

async function start(t, viewport, label, options) {
  return open(t, viewport, label, "#/settings", { initialize: installClients, initializeArg: options });
}

for (const viewport of [narrow, wide]) {
  test("MCP pairing opens one distinct review with no default grant at " + viewport.width, async t => {
    const page = await start(t, viewport, "mcp-pair-" + viewport.width);
    const dialog = page.getByRole("dialog", { name: /Permissions for Planner/ });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /914dcde1/);
    assert.match(await dialog.innerText(), /Praxis test/);
    assert.doesNotMatch(await dialog.innerText(), /private|Reviewer/);
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await dialog.getByRole("checkbox", { checked: true }).count(), 0);
    const grant = dialog.getByRole("button", { name: "Grant access" });
    assert.ok(await grant.isDisabled());
    await capture(page, "client-review-" + viewport.width);
    const description = async name => {
      const field = dialog.getByRole("checkbox", { name, exact: true });
      const id = await field.getAttribute("aria-describedby");
      return dialog.locator("#" + id).innerText();
    };
    assert.match(await description("Execute"), /with Read.*desktop.*review/i);
    assert.match(await description("Approve"), /other clients.*Read.*approve/i);
    const admin = await description("Admin");
    assert.match(admin, /Read and Execute.*Setup.*export.*update/i);
    assert.match(admin, /only.*operator.*grant/i);
    assert.match(await dialog.innerText(), /desktop owner.*decides/i);
    assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
    await dialog.getByRole("button", { name: "Full control", exact: true }).press("Enter");
    await dialog.getByRole("checkbox", { checked: true }).nth(3).waitFor();
    for (const name of ["Read", "Execute", "Approve", "Admin"]) {
      assert.ok(await dialog.getByRole("checkbox", { name, exact: true }).isChecked());
    }
    assert.ok(await grant.isDisabled());
    await dialog.getByRole("checkbox", { name: /pairing code matches/i }).check();
    await dialog.getByRole("checkbox", { name: "Admin", exact: true }).uncheck();
    await dialog.getByRole("checkbox", { name: "Approve", exact: true }).uncheck();
    await dialog.getByRole("checkbox", { name: "Admin", exact: true }).focus();
    await capture(page, "client-authority-" + viewport.width);
    assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
    assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await dialog.getByLabel("Request limit").fill("0");
    await dialog.getByRole("alert").waitFor();
    assert.ok(await grant.isDisabled());
    await dialog.getByLabel("Request limit").fill("4");
    await dialog.getByLabel("Access expires").selectOption("60");
    await dialog.getByText(/4 requests.*1 hour/i).waitFor();
    await capture(page, "client-limits-" + viewport.width);
    await grant.press("Enter");
    await page.waitForFunction(() => window.state.decisions.length === 1);
    const state = await page.evaluate(() => window.state);
    const [item] = state.decisions;
    assert.equal(item.version, 1);
    assert.equal(item.clientId, state.clients[0].id);
    assert.equal(item.workspaceId, state.selected.id);
    assert.deepEqual(item.grant.permissions.sort(), ["execute", "read"]);
    assert.equal(item.grant.maxRequests, 4);
    assert.ok(Math.abs(item.grant.expiresAt - Date.now() - 3600000) < 15000);
    assert.equal(state.clients[1].version, 3);
    await dialog.waitFor({ state: "hidden" });
  });
}

for (const viewport of [narrow, wide]) {
  for (const [choice, label] of [[undefined, "1 hour"], [15, "15 minutes"], [43200, "30 days"]]) {
    test("paired expiry matches the displayed choice, summary and saved duration " + (choice ?? "default") + " at " + viewport.width, async t => {
      const tag = "client-expiry-" + viewport.width + "-" + (choice ?? "default");
      const page = await start(t, viewport, tag);
      const dialog = page.getByRole("dialog", { name: /Permissions for Planner/ });
      await dialog.getByRole("checkbox", { name: /pairing code matches/i }).check();
      await dialog.getByRole("checkbox", { name: "Read", exact: true }).check();
      const expiry = dialog.getByLabel("Access expires");
      if (choice) await expiry.selectOption(String(choice));
      await expiry.focus();
      const displayed = await expiry.evaluate(field => [field.value, field.selectedOptions[0].textContent]);
      const summary = await dialog.locator("footer p").innerText();
      await capture(page, tag);
      const before = await page.evaluate(() => Date.now());
      await dialog.getByRole("button", { name: "Grant access" }).press("Enter");
      await page.waitForFunction(() => window.state.decisions.length === 1);
      const { decision, after } = await page.evaluate(() => ({ decision: window.state.decisions[0], after: Date.now() }));
      const minutes = choice ?? 60;
      const duration = decision.grant.expiresAt - before;
      assert.ok(duration >= minutes * 60000 && duration <= minutes * 60000 + (after - before));
      assert.ok(summary.includes(label), summary);
      assert.deepEqual(displayed, [String(minutes), "In " + label],
        "The selector must match the summary and the saved " + Math.round(duration / 60000) + " minutes");
      assert.deepEqual(decision.grant.permissions, ["read"]);
      assert.equal(await page.evaluate(() => window.state.decisions.length), 1);
    });
  }

  test("cancel and switch resets the paired expiry control at " + viewport.width, async t => {
    const page = await start(t, viewport, "client-expiry-switch-" + viewport.width);
    const dialog = page.getByRole("dialog");
    const expiry = dialog.getByLabel("Access expires");
    await expiry.selectOption("1440");
    await dialog.getByRole("button", { name: "Later" }).click();
    await page.getByRole("button", { name: "Manage MCP connections" }).click();
    await dialog.getByRole("button", { name: "Review Reviewer" }).click();
    assert.equal(await expiry.inputValue(), "60");
    await dialog.locator("footer").getByText(/5 requests.*1 hour/i).waitFor();
    assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
    await expiry.selectOption("10080");
    await dialog.locator("footer").getByText(/5 requests.*7 days/i).waitFor();
    const before = await page.evaluate(() => Date.now());
    await dialog.getByRole("button", { name: "Save changes" }).press("Enter");
    await page.waitForFunction(() => window.state.decisions.length === 1);
    assert.ok(await page.evaluate(start => {
      const [decision] = window.state.decisions;
      const at = decision.grant.expiresAt - 10080 * 60000;
      return decision.clientId === window.state.clients[1].id && at >= start && at <= Date.now();
    }, before));
  });
}

test("cancel leaves no grant and the operator can edit and revoke another client", async t => {
  const page = await start(t, narrow, "mcp-cancel");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Decline request" }).click();
  await page.waitForFunction(() => window.state.clients[0].status === "revoked");
  await page.getByRole("button", { name: "Manage MCP connections" }).click();
  await dialog.getByRole("button", { name: "Review Reviewer" }).click();
  await dialog.getByRole("checkbox", { name: "Approve", exact: true }).uncheck();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await page.waitForFunction(() => window.state.clients[1].version === 4);
  await page.getByRole("button", { name: "Manage MCP connections" }).click();
  await dialog.getByRole("button", { name: "Review Reviewer" }).click();
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await page.waitForFunction(() => window.state.clients[1].status === "revoked");
  assert.deepEqual(await page.evaluate(() => window.state.decisions.map(d => d.grant?.permissions ?? null)), [null, ["read"], null]);
});

for (const [viewport, status] of [[narrow, "granted"], [wide, "revoked"]]) {
  test("a pairing handled elsewhere retires the pending decision at " + viewport.width, async t => {
    const page = await start(t, viewport, "mcp-external-" + status);
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: /pairing code matches/i }).check();
    await dialog.getByRole("checkbox", { name: "Read", exact: true }).check();
    const grant = dialog.getByRole("button", { name: "Grant access" });
    await grant.focus();
    await page.evaluate(outcome => {
      const [first, second] = window.state.clients;
      second.name = first.name;
      Object.assign(first, { status: outcome, version: 2 }, outcome === "granted" &&
        { permissions: ["read"], expiresAt: Date.now() + 60000, maxRequests: 1 });
      document.dispatchEvent(new Event("visibilitychange"));
    }, status);
    await grant.waitFor({ state: "hidden" });
    const text = await dialog.innerText();
    assert.match(text, /pairing.*handled elsewhere/i);
    assert.match(text, status === "granted" ? /access was granted/i : /access (is|was) revoked/i);
    assert.match(text, /no further action/i);
    assert.doesNotMatch(text, /review again|refresh connections|914dcde1|5678abcd/i);
    assert.equal(await dialog.getByRole("button").count(), 1);
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && document.activeElement === el.querySelector("h1")));
    await capture(page, "client-external-" + status);
    const details = dialog.locator("details");
    await details.locator("summary").press("Enter");
    assert.match(await details.innerText(), /000000000001/);
    assert.doesNotMatch(await details.innerText(), /000000000002|914dcde1|5678abcd/);
    if (status === "granted") {
      await page.evaluate(() => {
        Object.assign(window.state.clients[0], { status: "revoked", version: 3, permissions: [], expiresAt: 0 });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await dialog.getByText(/access (is|was) revoked/i).waitFor();
      assert.doesNotMatch(await dialog.innerText(), /access was granted|914dcde1|5678abcd/i);
    }
    await dialog.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Manage MCP connections" }).press("Enter");
    await dialog.getByText(/Revoked/).first().waitFor();
    assert.doesNotMatch(await dialog.innerText(), /handled elsewhere/i);
    assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
  });
}

for (const reason of ["missing", "scope", "workspace", "requested again", "stale version", "mismatched code", "duplicate ID"]) {
  test("pairing review with " + reason + " never implies an outside decision", async t => {
    const page = await start(t, narrow, "mcp-pair-change-" + reason.replace(" ", "-"));
    const dialog = page.getByRole("dialog");
    const grant = dialog.getByRole("button", { name: "Grant access" });
    await grant.waitFor();
    await page.evaluate(change => {
      const [first, second] = window.state.clients;
      second.name = first.name;
      first.status = "granted";
      first.version++;
      if (change === "missing") window.state.clients.shift();
      if (change === "scope") first.requested = ["admin"];
      if (change === "workspace") window.state.selected.id = "workspace_new";
      if (change === "requested again") first.status = "pending";
      if (change === "stale version") first.version--;
      if (change === "mismatched code") first.code = "22223333";
      if (change === "duplicate ID") second.id = first.id;
      document.dispatchEvent(new Event("visibilitychange"));
    }, reason);
    await grant.waitFor({ state: "hidden" });
    assert.match(await dialog.innerText(), /cannot verify|changed.*review again/i);
    assert.doesNotMatch(await dialog.innerText(), /handled elsewhere|access was granted|914dcde1|5678abcd/i);
    assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
  });
}

for (const resolved of [false, true]) {
  test("losing managed access hides a " + (resolved ? "pairing receipt" : "pending review") + " during refresh", async t => {
    const page = await start(t, wide, "mcp-pair-lost-" + resolved, { existing: true });
    await page.getByRole("button", { name: "Manage workspaces", exact: true }).click();
    await page.getByRole("combobox", { name: "Active workspace" }).waitFor();
    await page.evaluate(() => {
      Object.assign(window.state.clients[0], { status: "pending", permissions: [], version: 3 });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Grant access" }).waitFor();
    if (resolved) {
      await page.evaluate(() => {
        Object.assign(window.state.clients[0], { status: "revoked", version: 4 });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await dialog.getByText(/access is revoked/i).waitFor();
    }
    await page.evaluate(() => {
      const bridge = window.__TAURI_INTERNALS__;
      const invoke = bridge.invoke.bind(bridge);
      bridge.invoke = async (command, args) => {
        const response = await invoke(command, args);
        if (command === "host_status" && window.releasePairing) response.deviceOperator = false;
        if (command === "review_mcp_clients" && args.operation.kind === "list") {
          await new Promise(resolve => { window.releasePairing = resolve; });
        }
        return response;
      };
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForFunction(() => !!window.releasePairing);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.locator("praxis-workspace-preferences").getByText(/registry is unavailable/i).waitFor();
    const before = await page.locator("praxis-client-access").innerText();
    await page.evaluate(() => window.releasePairing());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await page.locator("praxis-client-access").innerText();
    for (const text of [before, after]) {
      assert.doesNotMatch(text, /Planner|914dcde1|access is revoked|Grant access|Praxis test/i);
    }
    assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
  });
}

test("reconnect stays quiet and a stale grant requires a fresh review", async t => {
  const page = await start(t, wide, "mcp-stale", { existing: true, conflict: true });
  await page.getByRole("button", { name: "Manage MCP connections" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Review Planner" }).click();
  await dialog.getByRole("button", { name: "Full control", exact: true }).click();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await dialog.getByText(/changed.*review again/i).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Save changes" }).count(), 0);
  assert.equal(await page.evaluate(() => window.state.decisions.length), 1);
  await page.evaluate(() => { window.state.unavailable = true; });
  await dialog.getByRole("button", { name: "Refresh connections" }).click();
  await dialog.getByText(/cannot verify/i).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /private|914dcde1/);
  assert.equal(await page.evaluate(() => window.state.decisions.length), 1);
});

test("dismissing a request never grants it and a changed scope opens a fresh review", async t => {
  const page = await start(t, narrow, "mcp-scopes");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Full control", exact: true }).click();
  await dialog.getByRole("checkbox", { name: /pairing code matches/i }).check();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.evaluate(() => {
    Object.assign(window.state.clients[0], { version: 2, requested: ["admin"] });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await dialog.getByText(/Requested.*Admin/i).waitFor();
  assert.equal(await dialog.getByRole("checkbox", { checked: true }).count(), 0);
  assert.ok(await dialog.getByRole("button", { name: "Grant access" }).isDisabled());
  assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
  await dialog.getByRole("button", { name: "Later" }).click();
  await page.getByRole("button", { name: "Manage MCP connections" }).click();
  await dialog.getByRole("button", { name: "Review Planner" }).click();
  assert.equal(await dialog.getByRole("checkbox", { checked: true }).count(), 0);
  await page.evaluate(() => {
    window.state.selected.id = "workspace_new";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await dialog.getByText(/cannot verify|changed.*review again/i).waitFor();
  assert.doesNotMatch(await dialog.innerText(), /Planner|914dcde1/);
  assert.equal(await page.evaluate(() => window.state.decisions.length), 0);
});
