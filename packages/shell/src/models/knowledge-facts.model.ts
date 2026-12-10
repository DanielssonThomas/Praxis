import type { ProjectFact } from "@praxis/mcp";

export type Repository = { id: string; alias: string };

export type Evidence = ProjectFact["source"];

export type Target = NonNullable<ProjectFact["targetSource"]>;
