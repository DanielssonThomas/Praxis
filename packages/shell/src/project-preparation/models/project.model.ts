import type { inspectProject } from "../project.js";

export type Project = Awaited<ReturnType<typeof inspectProject>>;
