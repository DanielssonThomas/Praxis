export function nativeReleaseConfig(target, release) {
  return release && ["deb", "dmg"].includes(target) ? { version: "1.0.0" } : {};
}
