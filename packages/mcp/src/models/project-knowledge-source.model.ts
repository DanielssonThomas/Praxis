import type { OperationalStore } from "@praxis/state";

export type Registry = OperationalStore["workspaces"];

export type RegisteredCheckout = NonNullable<ReturnType<Registry["registeredCheckout"]>>;

export type Repositories = ReturnType<Registry["repositoriesFor"]>;
