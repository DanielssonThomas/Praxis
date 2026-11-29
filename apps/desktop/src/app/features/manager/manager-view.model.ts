import type { ManagerAction, ManagerResource } from "../../native/desktop-bridge.service";

export const managerActionLabels: Record<ManagerAction, string> = {
  inspect_task: "Inspecting task",
  inspect_worker: "Checking worker session",
  report_worker: "Recording worker progress",
  request_action: "Submitting an action request",
  search_web: "Searching the web",
  read_web: "Reading web content",
  read_file: "Reading a file",
  search_files: "Searching files",
  edit_file: "Editing a file",
  run_command: "Running a command",
  delegate: "Delegating work",
  run_tool: "Running a tool",
};

export interface ManagerProgress {
  readonly turnId: string;
  readonly label: string;
  readonly actions: readonly ManagerAction[];
  readonly showWithReply?: boolean;
}

export interface ManagerCard {
  readonly key: string;
  readonly title: string;
  readonly value: ManagerResource;
}

export interface ManagerCardSelection {
  readonly turnId: string;
  readonly key: string;
}

export interface ManagerTurn {
  readonly id: string;
  readonly workspaceId?: string;
  readonly prompt: string;
  readonly response: string;
  readonly cards: readonly ManagerCard[];
  readonly dismissedCards: readonly string[];
  readonly presentedCards: boolean;
}

export function managerCards(resources: ManagerResource[]): ManagerCard[] {
  const unavailable = { task: 0, session: 0 };
  return resources.map((value) => {
    switch (value.kind) {
      case "task":
        return { key: `task:${value.task.id}`, title: value.task.title, value };
      case "session":
        return { key: `session:${value.session.id}`, title: "Worker session", value };
      case "unavailable":
        // Only the ordered occurrence of each type is exposed for unavailable references.
        return {
          key: `unavailable:${value.resource}:${unavailable[value.resource]++}`,
          title: value.resource === "task" ? "Task unavailable" : "Worker session unavailable",
          value,
        };
    }
  });
}
