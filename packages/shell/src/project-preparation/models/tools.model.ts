export type Manager = "npm" | "pnpm";

export type NpmPackageArg = (spec: string, directory: string) => { type: string; fetchSpec: string | null };
