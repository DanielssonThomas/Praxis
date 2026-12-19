import type { Signal } from "@angular/core";
import type { ManagerCatalogEntry, ManagerContext, UsageMeasurement } from "../../../app/native/desktop-bridge.service";
import type { ShellView } from "./shell-view.model";

export interface ManagerComposerContext {
  readonly replying: boolean;
  readonly skillFailure: string;
  readonly skillOperation?: string;
  readonly context: ManagerContext | null;
  readonly usage: UsageMeasurement | null;
}

export interface ManagerCommands {
  readonly composerContext: Signal<ManagerComposerContext | null>;
  readonly skillCommands: Signal<readonly ManagerCatalogEntry[]>;
  submit(text: string): string | undefined;
  reset(): Promise<string | undefined>;
  refreshSkillCommands(): Promise<void>;
  showToolsets(): Promise<string | undefined>;
}

export type ShellCommand =
  | { kind: "empty" }
  | { kind: "navigate"; view: ShellView }
  | { kind: "help" }
  | { kind: "manager-reset" }
  | { kind: "manager-toolsets" }
  | { kind: "manager-daily-plan" }
  | { kind: "update" }
  | { kind: "unknown" }
  | { kind: "manager-prompt"; text: string };
