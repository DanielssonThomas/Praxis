import type { DesktopBridge } from "../../../app/native/desktop-bridge.service";

export type Health = Extract<Awaited<ReturnType<DesktopBridge["inspectSystemHealth"]>>, { status: "ok" }>["data"];

export type Check = Health["checks"][number];
