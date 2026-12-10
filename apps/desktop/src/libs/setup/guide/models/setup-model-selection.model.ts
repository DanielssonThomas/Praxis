export const setupRoles = ["Manager", "Worker"] as const;

export type SetupRole = typeof setupRoles[number];
