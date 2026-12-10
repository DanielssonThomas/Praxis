import { readFileSync } from "node:fs";
import { HermesKanban } from "@praxis/kanban";

// Called only by the disposable Windows qualification driver.
const [executable, home] = process.argv.slice(2);
const { triageOwner } = new HermesKanban({ executable, home });
const input = readFileSync(0, "utf8");
const value = input ? JSON.parse(input) : null;
const recovery = typeof value !== "string" && await triageOwner.recoveryCapability();
const result = value === null ? (recovery && recovery.available ? recovery : await triageOwner.capability()) :
  typeof value === "string" ? await triageOwner.checkoutIdentity(value)
    : await triageOwner.releaseAdmitted(value, recovery && recovery.available ? recovery.binding : undefined);
console.log(JSON.stringify(result ?? null));
