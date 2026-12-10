import type { RuntimeSessionSnapshot, Usage } from "@praxis/contracts";
import type { ManagerResource } from "../manager/models/resources.model.js";

export type ManagerRecord =
  | { kind: "snapshot"; snapshot: RuntimeSessionSnapshot; usage: Usage; resources?: ManagerResource[] }
  | { kind: "error"; message: string };

export interface Turn {
  payload: { turnId: string; prompt: string };
  response: HTMLParagraphElement;
}
