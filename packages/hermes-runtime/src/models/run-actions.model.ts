export interface ToolEvent {
  event: string;
  tool?: unknown;
  tool_call_id?: unknown;
  seq: number;
}
