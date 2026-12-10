import type { BigIntStats } from "node:fs";

export type Download = {
  source: string;
  sourceInfo: BigIntStats;
  target: string;
  targetInfo: BigIntStats;
};
