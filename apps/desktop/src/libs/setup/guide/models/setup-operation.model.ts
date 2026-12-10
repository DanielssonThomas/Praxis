import type { SetupProgress } from "../../../../app/native/desktop-bridge.service";

export type SetupOperation =
  | { kind: "working"; stage: SetupProgress }
  | { kind: "complete"; downloaded: boolean }
  | { kind: "error"; problem: string };
