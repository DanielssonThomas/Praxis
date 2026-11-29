import { InjectionToken } from "@angular/core";

import type { ManagerCommands } from "./shell-command.model";

export const MANAGER_COMMANDS = new InjectionToken<ManagerCommands>("Manager commands");
