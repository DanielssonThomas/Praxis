import assert from "node:assert/strict";
import test from "node:test";
import { nativeReleaseConfig } from "../apps/desktop/scripts/native-release.mjs";

test("optimized macOS and Linux bundles carry the v1 release version", () => {
  for (const target of ["dmg", "deb"]) {
    assert.equal(nativeReleaseConfig(target, true).version, "1.0.0");
    assert.deepEqual(nativeReleaseConfig(target, false), {});
  }
  assert.deepEqual(nativeReleaseConfig("nsis", true), {});
});
