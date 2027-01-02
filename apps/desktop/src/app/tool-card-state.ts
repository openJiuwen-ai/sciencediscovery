// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * The state one tool card keeps while its Session stays open.
 *
 * A finished run is redrawn as a replay in a different place in the transcript,
 * so the live card and its replay are different React instances. Keeping the
 * card's expanded state and lazy output read here lets the replay restore them
 * instead of starting collapsed. The cache belongs to one Session and is keyed
 * by run and tool call as well, so a different Session or tool never inherits
 * it. The output stream is deliberately not part of the key: a running trace
 * carries one, but the completed trace omits it when the final output is empty.
 */
export interface ToolCardState {
  /** The last output read for this card, if any. */
  fetched?: string;
  /** The `${stream}:${status}` key `fetched`/`unreadable` describe. */
  loaded?: string;
  open: boolean;
  /** The last read failed; remembered until the Session starts clean. */
  unreadable: boolean;
}

const EMPTY_STATE: ToolCardState = {
  fetched: undefined,
  loaded: undefined,
  open: false,
  unreadable: false,
};

/** Scope a card to its stable Session, run and tool-call identity. Absent
 *  without a Session and run: such a card has nowhere to lazily read from
 *  anyway. `outputStream` is a read destination, not part of this key. */
export function toolCardStateKey(
  sessionId: string | undefined,
  runId: string | undefined,
  toolId: string,
): string | undefined {
  if (sessionId === undefined || runId === undefined) return undefined;
  return [sessionId, runId, toolId].join("\u0000");
}

interface CardEntry {
  /** Latest status key a mounted open card asked for; stale resolutions are ignored. */
  activeKey?: string;
  /** In-flight lazy reads, keyed by `${stream}:${status}`, shared across remounts. */
  reads: Map<string, Promise<void>>;
  state: ToolCardState;
}

/** A small per-Session store so cards in both the live and replay subtrees see
 *  the same expanded/read state even when React replaces one subtree. */
export class ToolCardStore {
  private readonly entries = new Map<string, CardEntry>();
  private readonly listeners = new Map<string, Set<() => void>>();

  getState(key: string): ToolCardState {
    return this.entries.get(key)?.state ?? EMPTY_STATE;
  }

  subscribe(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  setOpen(key: string, open: boolean): void {
    const entry = this.ensure(key);
    if (entry.state.open === open) return;
    this.update(key, entry, { ...entry.state, open });
  }

  /** Stop applying a read this card no longer shows because it was folded
   *  shut. The in-flight request is not aborted; reopening reuses it. */
  deactivate(key: string): void {
    const entry = this.entries.get(key);
    if (entry !== undefined) entry.activeKey = undefined;
  }

  /** Read the substream once per stream+status, sharing the in-flight promise.
   *  An unmount does not cancel it: the replay card that takes over finishes
   *  the read the live card started. */
  beginRead(
    key: string,
    statusKey: string,
    load: () => Promise<string | undefined>,
  ): void {
    const entry = this.ensure(key);
    entry.activeKey = statusKey;
    if (entry.state.loaded === statusKey) return;
    if (entry.reads.has(statusKey)) return;
    let inFlight: Promise<void>;
    inFlight = load().then(
      (text) => {
        if (entry.reads.get(statusKey) === inFlight) entry.reads.delete(statusKey);
        if (entry.activeKey !== statusKey) return;
        this.update(key, entry, {
          ...entry.state,
          fetched: text,
          loaded: statusKey,
          unreadable: false,
        });
      },
      () => {
        if (entry.reads.get(statusKey) === inFlight) entry.reads.delete(statusKey);
        if (entry.activeKey !== statusKey) return;
        this.update(key, entry, {
          ...entry.state,
          loaded: statusKey,
          unreadable: true,
        });
      },
    );
    entry.reads.set(statusKey, inFlight);
  }

  private ensure(key: string): CardEntry {
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = { reads: new Map(), state: EMPTY_STATE };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private update(key: string, entry: CardEntry, state: ToolCardState): void {
    entry.state = state;
    this.entries.set(key, entry);
    for (const listener of [...(this.listeners.get(key) ?? [])]) listener();
  }
}
