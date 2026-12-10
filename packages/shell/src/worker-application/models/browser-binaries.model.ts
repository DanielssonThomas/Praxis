import type { BigIntStats } from "node:fs";

export type Directory = { source: string; target: string; original: BigIntStats; owned: BigIntStats };

export type Binary = { source: string; target: string; original: BigIntStats; owned: BigIntStats };
