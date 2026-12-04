import { Component, DestroyRef, Injectable, inject, input, output, signal } from '@angular/core';
import type { HeldIntakeRequest_Deserialize, HeldTicket, KanbanTask } from '../../../generated/desktop-ipc';
import { DesktopBridge } from '../../native/desktop-bridge.service';
import { WorkspaceOperatorService } from '../../native/workspace-operator.service';
import { ButtonAtom } from '../button/button-atom.component';
import { previewTicket } from './ticket-draft.model';
import { pendingMarker, reservePending, settlePending } from './pending-intake';
import type { DraftContext } from './ticket-draft.model';

// Keep an uncertain submission immutable across navigation and lock/unlock within this desktop session.
@Injectable({providedIn:'root'})
class PendingIntake { readonly requests = new Map<string,HeldIntakeRequest_Deserialize>(); }

@Component({selector:'praxis-ticket-intake',imports:[ButtonAtom],templateUrl:'./ticket-intake-molecule.component.html',styleUrl:'./ticket-intake-molecule.component.css'})
export class TicketIntakeMolecule {
  readonly seed = input('');
  readonly workspaceId = input<string>();
  readonly firstRun = input(false);
  readonly closed = output<void>();
  private readonly native = inject(DesktopBridge);
  private readonly access = inject(WorkspaceOperatorService);
  private readonly life = inject(DestroyRef);
  private readonly pending = inject(PendingIntake);
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected readonly request = signal<HeldIntakeRequest_Deserialize|null>(null);
  protected readonly saved = signal<HeldTicket|null>(null);
  protected readonly task = signal<KanbanTask|null>(null);
  protected readonly attempted = signal(false);
  protected readonly recoveryWorkspace = signal<string|null>(null);
  protected readonly projects = signal<{id:string;name:string}[]>([]);

  ngOnInit() { void this.review(this.seed()); }

  private async selected() {
    if (!this.access.canRead('workspaces')) throw new Error();
    let registry = await this.native.readWorkspaceRegistry();
    if (registry.status === 'error' && registry.error.code === 'locked' && this.access.managedReady() && this.access.canRead('workspaces')) {
      this.access.beginUnlock('workspaces','');
      registry = await this.native.unlockWorkspaceRegistry('');
      if (registry.status !== 'ok' || !this.access.canRead('workspaces') || !this.access.acceptUnlock('workspaces','')) throw new Error();
    }
    const selected = registry.status === 'ok' && registry.data.selected;
    if (!selected || (this.workspaceId() && this.workspaceId() !== selected.id) || !this.access.canRead('workspaces') || this.life.destroyed) throw new Error();
    return selected;
  }

  protected async review(text: string, projectId = '') {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const workspace = await this.selected();
      const prior = this.pending.requests.get(workspace.id);
      if (prior) {
        if (this.firstRun() !== (prior.firstRun === true)) {
          this.message.set('Check the existing pending ticket before starting another draft.'); return;
        }
        this.request.set(prior); this.attempted.set(true); this.message.set('Readback pending for the previous request.'); return;
      }
      const marker = pendingMarker(workspace.id);
      if (marker) { this.recoveryWorkspace.set(workspace.id); this.attempted.set(true); this.message.set(`Save unresolved for ${marker.id}. Check the original request; no new ticket will be created.`); return; }
      if (!text.trim()) return;
      const context: DraftContext = {workspace:workspace.name,conventions:[]};
      const read = (repositoryId?:string) => this.native.workspaceProjectKnowledge({action:'read',data:{workspaceId:workspace.id,repositoryId}});
      const knowledge = await read();
      if (knowledge.status === 'ok' && knowledge.data.workspace.id === workspace.id) {
        const repos = knowledge.data.repositories;
        this.projects.set(repos);
        const repo = repos.find(r => r.id === projectId) ?? (repos.length === 1 ? repos[0] : undefined);
        if (repos.length && !repo) { this.message.set('Which registered project is in scope?'); return; }
        if (repo) {
          context.project = repo.name;
          const detail = await read(repo.id);
          if (detail.status === 'ok' && detail.data.workspace.id === workspace.id && detail.data.inspection?.repositoryId === repo.id && detail.data.inspection.fresh) {
            context.base = detail.data.inspection.commit;
            context.conventions = detail.data.facts.filter(f => ['policy','verification','convention'].includes(f.category)).map(f => `${f.status}: ${f.summary}`);
          }
        }
      }
      const preview = previewTicket(text,context);
      if (preview.requirements.length > 32000) { this.message.set('Draft exceeds the intake limit. Shorten it before saving.'); return; }
      if ((await this.selected()).id !== workspace.id) throw new Error();
      const request = {...preview, workspaceId:workspace.id, requestId:crypto.randomUUID(), ...(this.firstRun() && {firstRun:true})};
      this.attempted.set(false);
      this.request.set(request); this.message.set('Preview only. Confirm to save without assigning a worker.');
    } catch { this.message.set('Open the selected workspace and verify its scope before drafting.'); }
    finally { this.busy.set(false); }
  }
  protected async recover() {
    const workspaceId = this.recoveryWorkspace();
    if (!workspaceId || this.busy()) return;
    this.busy.set(true);
    try {
      if ((await this.selected()).id !== workspaceId || !this.access.canRead('kanban')) throw new Error();
      const marker = pendingMarker(workspaceId);
      if (!marker) throw new Error();
      let result = await this.native.kanbanIntake({action:'recover',workspaceId,requestId:marker.id,digest:marker.digest});
      if (result.status === 'error' && result.error.kind === 'operator_required' && this.access.managedReady() && this.access.canRead('kanban') && !this.life.destroyed) {
        this.access.beginUnlock('kanban','');
        const unlocked = await this.native.kanbanUnlock('');
        if (unlocked.status !== 'ok' || !this.access.canRead('kanban') || !this.access.acceptUnlock('kanban','') || (await this.selected()).id !== workspaceId) throw new Error();
        result = await this.native.kanbanIntake({action:'recover',workspaceId,requestId:marker.id,digest:marker.digest});
      }
      if (this.life.destroyed || !this.access.canRead('kanban') || (await this.selected()).id !== workspaceId || result.status !== 'ok') throw new Error();
      if (result.data.status === 'pending') { this.message.set('Save unresolved. Check the original request again.'); return; }
      await settlePending({workspaceId,requestId:marker.id});
      this.pending.requests.delete(workspaceId);
      this.saved.set(result.data.openTicket);
      this.message.set(`Saved held ticket ${result.data.openTicket.nativeId}.`);
    } catch { this.message.set('Save unresolved. Verify workspace and Kanban access, then check the original request again.'); }
    finally { this.busy.set(false); }
  }
  protected async confirm() {
    const draft = this.request();
    if (!draft || this.busy() || this.saved()) return;
    this.busy.set(true);
    try {
      if ((await this.selected()).id !== draft.workspaceId || !this.access.canRead('kanban')) throw new Error();
      const existing = this.pending.requests.get(draft.workspaceId);
      if (existing && existing.requestId !== draft.requestId) { this.request.set(existing); this.attempted.set(true); this.message.set('An earlier save is awaiting readback.'); return; }
      if (!await reservePending(draft)) { this.request.set(null); this.message.set('A different request is pending for this workspace. Reopen its draft.'); return; }
      if (this.life.destroyed || !this.access.canRead('kanban')) throw new Error();
      this.pending.requests.set(draft.workspaceId,draft); this.attempted.set(true);
      let result = await this.native.kanbanIntake(draft);
      if (result.status === 'error' && result.error.kind === 'operator_required' && this.access.managedReady() && this.access.canRead('kanban') && !this.life.destroyed) {
        this.access.beginUnlock('kanban','');
        const unlocked = await this.native.kanbanUnlock('');
        if (unlocked.status !== 'ok' || !this.access.canRead('kanban') || !this.access.acceptUnlock('kanban','') || (await this.selected()).id !== draft.workspaceId) throw new Error();
        result = await this.native.kanbanIntake(draft);
      }
      if (this.life.destroyed || !this.access.canRead('kanban') || result.status !== 'ok') throw new Error();
      if (result.data.status === 'pending') this.message.set('Readback pending. Retry the same request.');
      else { await settlePending(draft); this.pending.requests.delete(draft.workspaceId); this.saved.set(result.data.openTicket); this.message.set(`Saved held ticket ${result.data.openTicket.nativeId}.`); }
    } catch { this.message.set(this.attempted() ? 'Save not confirmed. Unlock Kanban and retry the same request.' : 'Verify workspace and Kanban access before saving.'); }
    finally { this.busy.set(false); }
  }
  protected async open() {
    const saved = this.saved(); if (!saved || this.busy()) return;
    this.busy.set(true);
    try {
      if ((await this.selected()).id !== (this.request()?.workspaceId ?? this.recoveryWorkspace()) || !this.access.canRead('kanban')) throw new Error();
      const board = await this.native.kanbanList();
      const task = board.status === 'ok' && board.data.tasks.find(t => t.nativeId === saved.nativeId && t.task.id === saved.taskId);
      if (!task || !this.access.canRead('kanban') || this.life.destroyed) throw new Error();
      this.task.set(task);
    } catch { this.message.set('The saved ticket could not be read on this board.'); }
    finally { this.busy.set(false); }
  }
}
