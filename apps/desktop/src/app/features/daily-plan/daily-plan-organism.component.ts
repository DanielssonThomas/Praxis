import { afterNextRender, Component, computed, DestroyRef, ElementRef, inject, input, output, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DesktopBridge } from '../../native/desktop-bridge.service';
import { ButtonAtom } from '../../ui/button/button-atom.component';
import type { DailyPlanView_Serialize } from '../../../generated/desktop-ipc';

const CLOCK_MINUTE_MS = 60_000;

@Component({
  selector: 'praxis-daily-plan',
  imports: [ButtonAtom, RouterLink],
  templateUrl: './daily-plan-organism.component.html',
  styleUrl: './daily-plan-organism.component.css',
})
export class DailyPlanOrganism {
  private readonly bridge = inject(DesktopBridge);
  private readonly destroy = inject(DestroyRef);
  readonly embedded = input(false);
  readonly dismissed = output<void>();
  readonly activityRequested = output<void>();
  readonly origin = input.required<'manager' | 'overview'>();
  protected readonly plan = signal<DailyPlanView_Serialize | null>(null);
  protected readonly status = signal('Reading workspace observations…');
  private readonly now = signal(Date.now());
  private readonly clock = computed(() => {
    const zone = this.plan()?.zone;
    return zone ? new Intl.DateTimeFormat('en-GB', { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' }) : null;
  });
  protected readonly currentTime = computed(() => {
    const instant = new Date(this.now());
    return { iso: instant.toISOString(), label: this.clock()?.format(instant) };
  });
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
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');
  constructor() {
    afterNextRender(() => this.focusHeading());
    this.destroy.onDestroy(() => { this.loadSequence++; });
  }

  ngOnInit() {
    if (this.embedded()) this.startClock();
    void this.load();
  }

  focusHeading() {
    this.heading().nativeElement.focus();
  }

  private startClock() {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const now = Date.now();
      this.now.set(now);
      timer = setTimeout(tick, CLOCK_MINUTE_MS - now % CLOCK_MINUTE_MS);
    };
    tick();
    this.destroy.onDestroy(() => clearTimeout(timer));
  }

  protected displayObservedTime(value: string) {
    const instant = Date.parse(value);
    return this.embedded() && Number.isFinite(instant) ? this.clock()?.format(instant) ?? value : value;
  }

  protected async load() {
    const sequence = ++this.loadSequence;
    try {
      const response = await this.bridge.readDailyPlan(this.origin() === 'manager');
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
      this.status.set('Daily plan observations unavailable.');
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
      const response = await this.bridge.requestDailyDispatch(this.origin() === 'manager', request);
      if (response.status === 'ok') {
        this.submission = undefined;
        this.dispatchNotice.set('Dispatch requested. Review and approve it in Activity before work starts.');
        this.activityRequested.emit();
        await this.load();
      } else {
        this.dispatchNotice.set(response.error.message);
      }
    } catch { this.dispatchNotice.set('The request could not be confirmed. Open Activity before trying again.'); }
    finally { this.requesting.set(false); }
  }
}
