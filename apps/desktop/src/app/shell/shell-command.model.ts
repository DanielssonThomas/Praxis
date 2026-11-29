import type { Signal } from "@angular/core";
import type { ManagerCatalogKind, ManagerContext, UsageMeasurement } from "../native/desktop-bridge.service";
import type { ShellView } from "./shell-view.model";

export interface ManagerComposerContext {
  readonly context: ManagerContext | null;
  readonly usage: UsageMeasurement | null;
}

export interface ManagerCommands {
  readonly composerContext: Signal<ManagerComposerContext | null>;
  submit(text: string): string | undefined;
  reset(): Promise<string | undefined>;
  showCatalog(kind: ManagerCatalogKind): Promise<string | undefined>;
}

export type ShellCommand =
  | { kind: "empty" }
  | { kind: "navigate"; view: ShellView }
  | { kind: "help" }
  | { kind: "manager-reset" }
  | { kind: "manager-catalog"; catalog: ManagerCatalogKind }
  | { kind: "update" }
  | { kind: "unknown" }
  | { kind: "manager-prompt"; text: string };
