import { afterNextRender, Component, computed, ElementRef, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DesktopBridge } from '../../native/desktop-bridge.service';
import type { DailyPlanView_Serialize } from '../../../generated/desktop-ipc';

@Component({ selector: 'praxis-daily-plan', imports: [RouterLink], templateUrl: './daily-plan-template.component.html', styleUrl: './daily-plan-template.component.css' })
export class DailyPlanTemplate {
  private readonly bridge = inject(DesktopBridge);
  protected readonly origin = inject(ActivatedRoute).snapshot.queryParamMap.get('from') === 'manager' ? 'manager' : 'overview';
  protected readonly plan = signal<DailyPlanView_Serialize | null>(null);
  protected readonly status = signal('Reading workspace observations…');
  protected readonly selected = signal<string | null>(null);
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
  private async load() {
    try {
      const response = await this.bridge.readDailyPlan(this.origin === 'manager');
      if (response.status === 'ok') this.plan.set(response.data);
      else this.status.set(response.error.message);
    } catch { this.status.set('Daily plan observations unavailable. Return to the originating view to reconnect.'); }
  }
}
