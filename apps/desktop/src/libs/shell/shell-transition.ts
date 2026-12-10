import { DOCUMENT } from "@angular/common";
import { inject } from "@angular/core";
import type { ViewTransitionInfo } from "@angular/router";

export function workspaceDirection(from: string | undefined, to: string | undefined): "manager" | "overview" | null {
  if (from === "manager" && to === "overview") return "overview";
  if (from === "overview" && to === "manager") return "manager";
  return null;
}

let active: ViewTransition | undefined;

export function animateWorkspace({ transition, from, to }: ViewTransitionInfo): void {
  const document = inject(DOCUMENT);
  const direction = workspaceDirection(from.firstChild?.firstChild?.routeConfig?.path, to.firstChild?.firstChild?.routeConfig?.path);
  if (!direction || document.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    transition.skipTransition();
    return;
  }
  const root = document.documentElement;
  active = transition;
  root.dataset.praxisTransition = direction;
  root.dataset.praxisSnapshot = direction;
  // The destination stays in the live document while only the outgoing snapshot animates.
  const exposeDestination = () => {
    if (active === transition) delete root.dataset.praxisSnapshot;
  };
  void transition.updateCallbackDone.then(exposeDestination, exposeDestination);
  const finish = () => {
    if (active !== transition) return;
    exposeDestination();
    active = undefined;
    delete root.dataset.praxisTransition;
  };
  void transition.finished.then(finish, finish);
}
