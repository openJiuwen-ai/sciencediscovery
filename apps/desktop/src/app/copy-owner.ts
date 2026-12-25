// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * A same-tab reload handoff, never an authentication decision. The API still
 * checks access and supplies the server-specific scope. No user, target, or
 * credential value is copied to either storage. Only a new random epoch is
 * shared. The per-tab owner is transferred once, on a regular page unload.
 */
const epochKey = "sd.copy.login-epoch.v1";
const accountKey = "sd.copy.reload.v1";
const localKey = "sd.copy.local-reload.v1";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Mode = "account" | "local" | undefined;
type Principal = { userId: number; openId: string };
export type CopyIdentity = { owner: string | undefined; generation: number; resumed?: boolean };

export function sameCopyAccount(a?: Principal, b?: Principal): boolean {
  return !!a && !!b && Number.isSafeInteger(a.userId) && a.userId > 0 && a.userId === b.userId && !!a.openId && a.openId === b.openId;
}

export class CopyOwners {
  private epoch?: string;
  private mode: Mode = undefined;
  private current: CopyIdentity = { owner: undefined, generation: 0 };

  constructor(
    private readonly shared: () => Store = () => globalThis.localStorage,
    private readonly tab: () => Store = () => globalThis.sessionStorage,
    private readonly generate: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  private issue(): string {
    const value = this.generate();
    if (!uuid.test(value)) throw new Error("Invalid copy generation");
    return value;
  }

  private clearTicket(): void {
    const storage = this.tab();
    for (const key of [accountKey, localKey]) {
      storage.removeItem(key);
      if (storage.getItem(key) !== null) throw new Error("Copy handoff not cleared");
    }
  }

  private select(mode: Mode, epoch?: string, owner?: string, resumed = false): CopyIdentity {
    this.epoch = epoch;
    this.mode = mode;
    this.current = { owner, generation: this.current.generation + 1, resumed };
    return this.current;
  }

  /** Stale or unobservable login: isolate in memory, without notifying peers again. */
  detach(): CopyIdentity {
    try { this.clearTicket(); } catch { /* storage unavailable */ }
    return this.select(undefined);
  }

  private publishEpoch(): string {
    const shared = this.shared();
    try {
      const value = this.issue();
      shared.setItem(epochKey, value);
      if (shared.getItem(epochKey) !== value) throw new Error("Copy epoch changed");
      return value;
    } catch (error) {
      // Quota may prevent writes but still allow invalidating the previous epoch.
      try { shared.removeItem(epochKey); } catch { /* fail closed in this window */ }
      throw error;
    }
  }

  /** Called once on mount. An opener clone, a new navigation and a restored
   * history entry must never pick up an old tab's requests. */
  start(mode: Mode, reload: boolean): CopyIdentity {
    if (this.current.generation) return this.current;
    if (!mode) return this.detach();
    try {
      const ticket = reload ? this.tab().getItem(mode === "account" ? accountKey : localKey) : null;
      this.clearTicket();
      const shared = this.shared().getItem(epochKey);
      const epoch = shared && uuid.test(shared) ? shared : this.publishEpoch();
      const [saved, owner] = ticket?.split(":") ?? [];
      const valid = !!owner && uuid.test(owner) && saved === epoch && shared === epoch && ticket === epoch + ":" + owner;
      return this.select(mode, epoch, valid ? owner : this.issue(), valid);
    } catch {
      return this.detach();
    }
  }

  /** Explicit sign-in (including the same account), sign-out or credential replacement. */
  rotate(mode?: Mode): CopyIdentity {
    try {
      const epoch = this.publishEpoch();
      this.clearTicket();
      return this.select(mode, epoch, mode ? this.issue() : undefined);
    } catch {
      return this.detach();
    }
  }

  check(): CopyIdentity {
    if (!this.epoch) return this.current;
    try {
      if (this.shared().getItem(epochKey) === this.epoch) return this.current;
    } catch { /* fail closed */ }
    return this.detach();
  }

  /** Delivery can be delayed or missed while frozen. Check the live epoch
   * instead of relying on an event's old payload. */
  changed(key: string): CopyIdentity | undefined {
    return key === epochKey ? this.check() : undefined;
  }

  leave(): void {
    const { owner } = this.check();
    if (!owner || !this.epoch || !this.mode) return;
    try {
      this.clearTicket();
      this.tab().setItem(this.mode === "account" ? accountKey : localKey, this.epoch + ":" + owner);
    } catch {
      this.detach();
    }
  }
}
