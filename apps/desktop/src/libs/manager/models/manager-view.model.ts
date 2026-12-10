import type { ManagerAction, ManagerResource } from "../../../app/native/desktop-bridge.service";

export interface ManagerProgress {
  readonly turnId: string;
  readonly label: string;
  readonly actions: readonly ManagerAction[];
  readonly showWithReply?: boolean;
}

export interface ManagerCard {
  readonly key: string;
  readonly title: string;
  readonly value: ManagerResource;
}

export interface ManagerCardSelection {
  readonly turnId: string;
  readonly key: string;
}

export interface ManagerTurn {
  readonly id: string;
  readonly workspaceId?: string;
  readonly prompt: string;
  readonly response: string;
  readonly cards: readonly ManagerCard[];
  readonly dismissedCards: readonly string[];
  readonly presentedCards: boolean;
}
