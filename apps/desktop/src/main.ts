import { bootstrapApplication } from "@angular/platform-browser";
import { provideRouter, withHashLocation, withViewTransitions } from "@angular/router";
import { inject } from "@angular/core";
import { ManagerService } from "./libs/manager";
import { MANAGER_COMMANDS, animateWorkspace, ShellTemplate } from "./libs/shell";
import { routes } from "./app/shell/shell.routes";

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
