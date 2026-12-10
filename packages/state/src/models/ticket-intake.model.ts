export type Row = { id: string; board: string; source: string | null; native_id: string | null; confirmed: number; payload: string };

export type FirstTicketRow = Row & { request: string };

export type JiraImportProof = { sourceKey: string; issueId: string; verify(): boolean };
