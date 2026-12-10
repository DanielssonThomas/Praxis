import { InjectionToken } from "@angular/core";

import type { ManagerCommands } from "./models/shell-command.model";

export const MANAGER_COMMANDS = new InjectionToken<ManagerCommands>("Manager commands");
