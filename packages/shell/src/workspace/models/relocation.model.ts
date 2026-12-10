import type { RelocationDetails } from "@praxis/contracts";
import type { OperationalStore } from "@praxis/state";

export type Registry = OperationalStore["workspaces"];

export type Checkout = NonNullable<ReturnType<Registry["registeredCheckout"]>>;

export type Worktree = RelocationDetails["worktrees"][number];
