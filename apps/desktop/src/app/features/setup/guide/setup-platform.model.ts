import type { SetupEnvironment } from "../../../native/desktop-bridge.service";

const platformNames = { windows: "Windows", linux: "Linux", macos: "macOS" } as const;

function windowsShellPath(path: string): string {
  const verbatim = "\\\\?\\";
  const unc = verbatim + "UNC\\";
  if (path.startsWith(unc)) return "\\\\" + path.slice(unc.length);
  if (path.startsWith(verbatim) && /^[a-z]:\\/i.test(path.slice(verbatim.length))) {
    return path.slice(verbatim.length);
  }
  return path;
}

export function managerSetupFor(environment: SetupEnvironment) {
  if (environment.os === "other") return null;
  const windows = environment.os === "windows";
  const root = windows ? windowsShellPath(environment.hostDirectory) : environment.hostDirectory;
  const quote = (text: string) => "'" + text.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  const node = windows ? root + "\\bin\\node.exe" : root + "/bin/node";
  const script = windows ? root + "\\setup\\install-hermes-manager.mjs" : root + "/setup/install-hermes-manager.mjs";
  const installation = windows
    ? "https://hermes-agent.nousresearch.com/docs/user-guide/windows-native"
    : "https://hermes-agent.nousresearch.com/docs/getting-started/installation";
  return {
    name: platformNames[environment.os],
    architecture: environment.architecture,
    shell: windows ? "PowerShell" : "Terminal",
    installation,
    command: (windows ? "& " : "") + quote(node) + " " + quote(script),
    prebuiltAxiom: environment.os === "linux" && environment.architecture === "x64",
  };
}
