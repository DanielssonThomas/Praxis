import type { OverviewPane } from "./overview-server.model.js";
import type { SessionControlView } from "./session-control.model.js";

export type PaneId = OverviewPane["session"]["id"];

export interface PaneElements {
  card: HTMLElement;
  title: HTMLHeadingElement;
  ticket: HTMLParagraphElement;
  status: HTMLParagraphElement;
  focus: HTMLParagraphElement;
  output: HTMLPreElement;
  expansion: HTMLDivElement;
  details: HTMLParagraphElement;
  controls: PaneControls;
  button: HTMLButtonElement;
}

export interface PaneControls {
  mode: HTMLParagraphElement;
  feedback: HTMLParagraphElement;
  take: HTMLButtonElement;
  return: HTMLButtonElement;
  form: HTMLFormElement;
  text: HTMLTextAreaElement;
  send: HTMLButtonElement;
  busy: boolean;
  view?: SessionControlView;
}
