import type { HeldIntakeRequest_Deserialize } from '../../../generated/desktop-ipc';

// The host ledger owns draft content. Only an opaque ID and a check of the
// exact confirmed payload survive a renderer restart on this device.
const key = (workspace: string) => `praxis.held-intake.v1.${workspace}`;
export function pendingMarker(workspace: string): {id:string; digest:string} | null {
  const raw = localStorage.getItem(key(workspace));
  if (raw === null) return null;
  const marker = JSON.parse(raw);
  if (typeof marker?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(marker.id) || !/^[a-f0-9]{64}$/.test(marker.digest)) throw new Error('Invalid pending marker');
  return {id:marker.id,digest:marker.digest};
}
export async function draftDigest(draft: HeldIntakeRequest_Deserialize) {
  const bytes = new TextEncoder().encode(JSON.stringify([draft.workspaceId,draft.requestId,draft.title,draft.requirements]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b => b.toString(16).padStart(2,'0')).join('');
}
export async function reservePending(draft: HeldIntakeRequest_Deserialize) {
  const digest = await draftDigest(draft);
  return navigator.locks.request(key(draft.workspaceId), () => {
    const prior = pendingMarker(draft.workspaceId);
    if (prior) return prior.id === draft.requestId && prior.digest === digest;
    localStorage.setItem(key(draft.workspaceId),JSON.stringify({id:draft.requestId,digest}));
    return true;
  });
}
export async function settlePending(draft: Pick<HeldIntakeRequest_Deserialize, 'workspaceId' | 'requestId'>) {
  await navigator.locks.request(key(draft.workspaceId), () => {
    if (pendingMarker(draft.workspaceId)?.id === draft.requestId) localStorage.removeItem(key(draft.workspaceId));
  });
}
