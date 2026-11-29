const toolActions = [
  ["mcp__praxis__inspect_task", "inspect_task"],
  ["mcp__praxis__inspect_worker", "inspect_worker"],
  ["mcp__praxis__report_worker", "report_worker"],
  ["mcp__praxis__request_action", "request_action"],
  ["web_search", "search_web"],
  ["web_extract", "read_web"],
  ["read_file", "read_file"],
  ["search_files", "search_files"],
  ["write_file", "edit_file"],
  ["patch", "edit_file"],
  ["terminal", "run_command"],
  ["delegate_task", "delegate"],
] as const;

export type HermesRunAction = (typeof toolActions)[number][1] | "run_tool";
const actionByTool = new Map<string, HermesRunAction>(toolActions);

interface ToolEvent {
  event: string;
  tool?: unknown;
  tool_call_id?: unknown;
  seq: number;
}

export class RunActions {
  readonly #active: Map<string, { tool: string; action: HermesRunAction }>;

  constructor(previous?: RunActions) {
    this.#active = new Map(previous && previous.#active);
  }

  update({ event, tool, tool_call_id, seq }: ToolEvent): void {
    if (event !== "tool.started" && event !== "tool.completed" && event !== "tool.failed") return;
    const key = typeof tool_call_id === "string" && tool_call_id.length <= 256 ? `call:${tool_call_id}` : undefined;
    const name = typeof tool === "string" && tool.length <= 256 ? tool : "";
    if (event === "tool.started") {
      const oldest = this.#active.keys().next().value;
      if (this.#active.size >= 32 && oldest !== undefined) this.#active.delete(oldest);
      this.#active.set(key ?? `event:${seq}`, { tool: name, action: actionByTool.get(name) ?? "run_tool" });
    } else if (key) {
      this.#active.delete(key);
    } else {
      const match = [...this.#active].find(([, active]) => active.tool === name);
      if (match) this.#active.delete(match[0]);
    }
  }

  clear(): void { this.#active.clear(); }

  labels(): HermesRunAction[] {
    return [...new Set([...this.#active.values()].map(({ action }) => action))];
  }
}
