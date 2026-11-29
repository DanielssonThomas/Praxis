import { InjectionToken } from "@angular/core";

interface ManagerCommands {
  submit(text: string): string | undefined;
  reset(): Promise<string | undefined>;
}

export const MANAGER_COMMANDS = new InjectionToken<ManagerCommands>("Manager commands");
