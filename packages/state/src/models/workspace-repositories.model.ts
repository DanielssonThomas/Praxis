export type RepositoryChoice = {
  path: string;
  label: string;
  alias: string;
  repositoryAnchor: string | null;
  checkoutAnchor: string | null;
  checkoutRootAnchor: string;
  remoteKey: string | null;
};

export type RepositoryRow = { id: string; name: string; alias: string; remote_key: string | null };

export type CheckoutRow = { id: string; path: string; repository_id: string };

export type CheckoutIdentity = CheckoutRow & { checkout_root_anchor: string };
