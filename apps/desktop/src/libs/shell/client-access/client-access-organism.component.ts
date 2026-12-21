import { DOCUMENT } from "@angular/common";
import { afterRenderEffect, Component, computed, DestroyRef, effect, ElementRef, inject, input, signal, untracked, viewChild } from "@angular/core";
import { ClientPermissions } from "../../../app/native/client-permissions.service";
import type { McpClient, McpPermission } from "../../../generated/desktop-ipc";
import { ButtonAtom } from "../../ui/button";

@Component({
  selector: "praxis-client-access",
  imports: [ButtonAtom],
  templateUrl: "./client-access-organism.component.html",
  styleUrl: "./client-access-organism.component.css",
})
export class ClientAccessOrganism {
  private readonly document = inject(DOCUMENT);
  protected readonly owner = inject(ClientPermissions);
  readonly disabled = input(false);
  private readonly dialog = viewChild<ElementRef<HTMLDialogElement>>("dialog");
  private readonly title = viewChild<ElementRef<HTMLHeadingElement>>("title");
  protected readonly permissions = [
    { key: "read", name: "Read", help: "View available workers and repositories. Inspect and follow this client's work." },
    { key: "execute", name: "Execute", help: "Request work. With Read, request desktop actions for review. Each new request counts, even if declined." },
    { key: "approve", name: "Approve", help: "Deny other clients' requests. Add Read to inspect and approve them." },
    { key: "admin", name: "Admin", help: "Read the access log. With Read and Execute, request Setup, exports and updates. Only the local operator can grant access." },
  ] as const;
  protected readonly checks = signal<McpPermission[]>([]);
  protected readonly matches = signal(false);
  protected readonly limit = signal(1);
  protected readonly duration = signal(60);
  protected readonly durations = [
    { minutes: 15, label: "15 minutes" }, { minutes: 60, label: "1 hour" },
    { minutes: 1440, label: "1 day" }, { minutes: 10080, label: "7 days" }, { minutes: 43200, label: "30 days" },
  ];
  protected readonly period = computed(() => this.durations.find(item => item.minutes === this.duration())?.label);
  protected readonly validLimit = computed(() => Number.isInteger(this.limit()) && this.limit() >= 1 && this.limit() <= 1000);
  protected readonly valid = computed(() => this.checks().length > 0 && this.validLimit() && !!this.period() &&
    (this.owner.selected()?.status === "granted" || this.matches()) && !this.owner.saving());

  constructor() {
    effect(() => {
      const client = this.owner.selected();
      this.checks.set(client?.permissions ?? []);
      this.limit.set(client?.maxRequests || 1);
      this.duration.set(60);
      this.matches.set(false);
    });
    let access = this.owner.access();
    effect(() => {
      const current = this.owner.access();
      if (current !== access) untracked(() => this.owner.reset());
      access = current;
    });
    afterRenderEffect(() => {
      const dialog = this.dialog()?.nativeElement;
      const title = this.title()?.nativeElement;
      this.owner.selected();
      if (dialog && title) {
        if (!dialog.open) dialog.showModal();
        title.focus();
      }
    });
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    const poll = async () => {
      clearTimeout(timer);
      if (closed || this.document.hidden) return;
      if (!this.disabled() && (this.owner.visible() || !this.document.querySelector("dialog[open]"))) {
        await this.owner.refresh(true);
      }
      if (!closed && !this.document.hidden) timer = setTimeout(poll, 8000);
    };
    this.document.addEventListener("visibilitychange", poll);
    inject(DestroyRef).onDestroy(() => {
      closed = true;
      clearTimeout(timer);
      this.document.removeEventListener("visibilitychange", poll);
      this.owner.reset();
    });
    void poll();
  }

  protected state(client: McpClient) {
    if (client.status === "pending") return "Waiting for review";
    if (client.status === "revoked") return "Revoked";
    if (!client.expiresAt || client.expiresAt <= Date.now()) return "Expired";
    return "Until " + new Date(client.expiresAt).toLocaleString();
  }

  protected describe(items: McpPermission[]) {
    return this.permissions.filter(p => items.includes(p.key)).map(p => p.name).join(", ") || "None";
  }

  protected fullControl() {
    this.checks.set(this.permissions.map(p => p.key));
  }

  protected toggle(key: McpPermission, checked: boolean) {
    this.checks.update(current => checked ? [...current, key] : current.filter(k => k !== key));
  }

  protected save(client: McpClient) {
    if (!this.valid()) return;
    void this.owner.update(client, { permissions: this.checks(), maxRequests: this.limit(),
      expiresAt: Date.now() + this.duration() * 60000 });
  }

  protected close(event?: Event) {
    event?.preventDefault();
    this.owner.close();
  }
}
