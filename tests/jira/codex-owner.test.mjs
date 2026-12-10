import assert from "node:assert/strict";
import { test } from "node:test";
import { win32 } from "node:path";
import { resolveJiraCodex } from "../../scripts/desktop/jira-codex.mjs";

const windowsApps = "C:\\Program Files\\WindowsApps";
const family = "OpenAI.Codex_2p2nqsd0c76g0";
const publisher = "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B";
const oldPackage = "OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0";
const currentPackage = "OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0";
const resource = (location) => win32.join(location, "app", "resources", "codex.exe");
const stale = resource(win32.join(windowsApps, oldPackage));
const registered = {
  name: "OpenAI.Codex", family, publisher, fullName: currentPackage, architecture: "x64",
  signatureKind: "Store", status: "Ok", installLocation: win32.join(windowsApps, currentPackage),
};
const replacement = resource(registered.installLocation);

function windows(registrations = [registered], physicalExecutable = async (target) => target) {
  return { platform: "win32", architecture: "x64", registrations: async () => registrations, physicalExecutable };
}

test("a stale configured Store Codex executable resolves to the current registered image", async () => {
  assert.equal(await resolveJiraCodex(stale, windows()), replacement);
});

test("registered Store ownership supports an alternate WindowsApps drive", async () => {
  const alternate = { ...registered, installLocation: win32.join("D:\\WindowsApps", currentPackage) };
  assert.equal(await resolveJiraCodex(stale, windows([alternate])), resource(alternate.installLocation));
});

test("an absent, ambiguous, or differently signed registered package is refused", async () => {
  for (const packages of [[], [registered, registered], [{ ...registered, publisher: "CN=Other" }],
    [{ ...registered, family: "OpenAI.Codex_other" }], [{ ...registered, signatureKind: "Developer" }],
    [{ ...registered, architecture: "arm64" }], [{ ...registered, status: "Modified" }],
    [{ ...registered, installLocation: win32.join("C:\\Users\\Fixture", currentPackage) }]]) {
    await assert.rejects(resolveJiraCodex(stale, windows(packages)), /registered Codex Store package/);
  }
  await assert.rejects(resolveJiraCodex(stale, { ...windows(), architecture: "arm64" }), /architecture differs/);
  await assert.rejects(resolveJiraCodex(stale, windows([registered], async () => undefined)), /executable is unavailable/);
  await assert.rejects(resolveJiraCodex(stale, windows([registered], async () => "C:\\Users\\Fixture\\codex.exe")),
    /executable is unavailable/);
});

test("configured non-Store commands and other platforms keep their existing behavior", async () => {
  const unused = () => assert.fail("Unscoped command resolution must not query Store registrations");
  for (const configured of ["codex", "C:\\Tools\\codex.exe", "C:\\Users\\Fixture\\WindowsApps\\codex.exe"]) {
    assert.equal(await resolveJiraCodex(configured, { ...windows(), registrations: unused }), configured);
  }
  assert.equal(await resolveJiraCodex(stale, { ...windows(), platform: "linux", registrations: unused }), stale);
});
