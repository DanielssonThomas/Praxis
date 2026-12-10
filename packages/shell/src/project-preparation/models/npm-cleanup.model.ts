import type { captureNpmInventory } from "../npm-inventory.js";

export type Inventory = Awaited<ReturnType<typeof captureNpmInventory>>;

export type Entry = Inventory["entries"][number];
