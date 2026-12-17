import type { ModelRole } from '@preload/contracts';

interface ActiveProvider {
  roles: Map<ModelRole, number>;
}

/**
 * Tracks in-flight model calls made by this app, so the top bar can show which
 * role slot is currently using the local gateway. Gateway activity caused by
 * external clients is deliberately not invented as a local slot.
 */
export class RuntimeTracker {
  private readonly active = new Map<string, ActiveProvider>();

  begin(providerId: string, role: ModelRole): () => void {
    let entry = this.active.get(providerId);
    if (!entry) {
      entry = { roles: new Map() };
      this.active.set(providerId, entry);
    }
    entry.roles.set(role, (entry.roles.get(role) ?? 0) + 1);
    let released = false;

    return () => {
      if (released) {
        return;
      }
      released = true;
      const current = this.active.get(providerId);
      if (!current) {
        return;
      }
      const next = (current.roles.get(role) ?? 0) - 1;
      if (next > 0) {
        current.roles.set(role, next);
      } else {
        current.roles.delete(role);
      }
      if (current.roles.size === 0) {
        this.active.delete(providerId);
      }
    };
  }

  getActiveRoles(providerId: string): ModelRole[] {
    return Array.from(this.active.get(providerId)?.roles.keys() ?? []);
  }

  /** 全应用当前进行中的角色槽位计数（跨供应商汇总）。 */
  getActiveSlotCounts(): Array<{ role: ModelRole; active: number }> {
    const counts = new Map<ModelRole, number>();
    for (const provider of this.active.values()) {
      for (const [role, count] of provider.roles) {
        counts.set(role, (counts.get(role) ?? 0) + count);
      }
    }
    return Array.from(counts, ([role, active]) => ({ role, active }));
  }
}
