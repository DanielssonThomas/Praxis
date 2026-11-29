import type { ShellView } from "./shell-view.model";

export interface ManagerCommands {
  submit(text: string): string | undefined;
  reset(): Promise<string | undefined>;
}

export type ShellCommand =
  | { kind: "empty" }
  | { kind: "navigate"; view: ShellView }
  | { kind: "help" }
  | { kind: "manager-reset" }
  | { kind: "unknown" }
  | { kind: "manager-prompt"; text: string };
