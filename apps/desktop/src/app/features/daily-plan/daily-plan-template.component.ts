import { afterNextRender, Component, computed, ElementRef, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DesktopBridge } from '../../native/desktop-bridge.service';
import type { DailyPlanView_Serialize } from '../../../generated/desktop-ipc';
import { ActivityService } from '../activity';

@Component({ selector: 'praxis-daily-plan', imports: [RouterLink], templateUrl: './daily-plan-template.component.html', styleUrl: './daily-plan-template.component.css' })
export class DailyPlanTemplate {
  private readonly bridge = inject(DesktopBridge);
  private readonly activity = inject(ActivityService);
  protected readonly origin = inject(ActivatedRoute).snapshot.queryParamMap.get('from') === 'manager' ? 'manager' : 'overview';
  protected readonly plan = signal<DailyPlanView_Serialize | null>(null);
  protected readonly status = signal('Reading workspace observations…');
  protected readonly selected = signal<string | null>(null);
  protected readonly requesting = signal(false);
  protected readonly dispatchNotice = signal('');
  private loadSequence = 0;
  private submission?: { ticketId: string; previewId: string; submissionId: string };
  protected readonly detail = computed(() => this.plan()?.tickets.find(t => t.id === this.selected()));
  protected readonly lanes = computed(() => {
    const groups = new Map<string, DailyPlanView_Serialize['tickets']>();
    for (const ticket of this.plan()?.tickets ?? []) {
      const lane = groups.get(ticket.lane) ?? [];
      lane.push(ticket); groups.set(ticket.lane, lane);
    }
    return [...groups.entries()];
  });
  private readonly heading = viewChild.required<ElementRef>('heading');
  constructor() {
    afterNextRender(() => this.heading().nativeElement.focus());
    void this.load();
  }
  protected async load() {
    const sequence = ++this.loadSequence;
    try {
      const response = await this.bridge.readDailyPlan(this.origin === 'manager');
      if (sequence !== this.loadSequence) return;
      if (response.status === 'ok') {
        const submission = this.submission;
        if (submission && response.data.tickets.some(ticket => ticket.id === submission.ticketId && ticket.dispatchReceipt)) {
          this.submission = undefined;
        }
        this.plan.set(response.data);
      }
      else {
        this.plan.set(null);
        this.status.set(response.error.message);
      }
    } catch {
      if (sequence !== this.loadSequence) return;
      this.plan.set(null);
      this.status.set('Daily plan observations unavailable. Return to the originating view to reconnect.');
    }
  }

  protected async requestDispatch(ticket: DailyPlanView_Serialize['tickets'][number]) {
    if (!ticket.dispatch || this.requesting()) return;
    const previewId = ticket.dispatch.previewId;
    const request = this.submission?.ticketId === ticket.id && this.submission.previewId === previewId
      ? this.submission : { ticketId: ticket.id, previewId, submissionId: crypto.randomUUID() };
    this.submission = request;
    this.requesting.set(true);
    try {
      const response = await this.bridge.requestDailyDispatch(this.origin === 'manager', request);
      if (response.status === 'ok') {
        this.submission = undefined;
        this.dispatchNotice.set('Dispatch requested. Review and approve it in Activity before work starts.');
        this.openActivity();
        await this.load();
      } else {
        this.dispatchNotice.set(response.error.message);
      }
    } catch { this.dispatchNotice.set('The request could not be confirmed. Open Activity before trying again.'); }
    finally { this.requesting.set(false); }
  }

  protected openActivity() {
    this.activity.opened.set(true);
  }
}
