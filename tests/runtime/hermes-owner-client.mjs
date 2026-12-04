import { readFileSync } from "node:fs";
import { HermesKanban } from "@praxis/kanban";

// Called only by the disposable Windows qualification driver.
const [executable, home] = process.argv.slice(2);
const { triageOwner } = new HermesKanban({ executable, home });
const input = readFileSync(0, "utf8");
const result = input ? await triageOwner.releaseAdmitted(JSON.parse(input)) : await triageOwner.capability();
console.log(JSON.stringify(result));
