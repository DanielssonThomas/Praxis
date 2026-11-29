import { bootstrapApplication } from "@angular/platform-browser";
import { provideRouter, withHashLocation } from "@angular/router";
import { inject } from "@angular/core";
import { ManagerService } from "./app/features/manager";
import { MANAGER_COMMANDS } from "./app/shell/manager-commands";
import { routes } from "./app/shell/shell.routes";
import { ShellTemplate } from "./app/shell/shell-template.component";

void bootstrapApplication(ShellTemplate, {
  providers: [
    provideRouter(routes, withHashLocation()),
    {
      provide: MANAGER_COMMANDS,
      useFactory: () => inject(ManagerService),
    },
  ],
});
