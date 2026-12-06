import { bootstrapApplication } from "@angular/platform-browser";
import { provideRouter, withHashLocation, withViewTransitions } from "@angular/router";
import { inject } from "@angular/core";
import { ManagerService } from "./app/features/manager";
import { MANAGER_COMMANDS } from "./app/shell/manager-commands";
import { routes } from "./app/shell/shell.routes";
import { animateWorkspace } from "./app/shell/shell-transition";
import { ShellTemplate } from "./app/shell/shell-template.component";

void bootstrapApplication(ShellTemplate, {
  providers: [
    provideRouter(routes, withHashLocation(), withViewTransitions({
      skipInitialTransition: true,
      onViewTransitionCreated: animateWorkspace,
    })),
    {
      provide: MANAGER_COMMANDS,
      useFactory: () => inject(ManagerService),
    },
  ],
}).then(() => document.getElementById("startup-fallback")?.remove()).catch(() => {
  const heading = document.querySelector("#startup-fallback h1");
  if (heading) heading.textContent = "Praxis could not start";
});
