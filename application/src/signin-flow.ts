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
 * Main-process ownership of the active system-browser sign-in flow.
 *
 * A flow is identified by the callback server's per-flow nonce. Starting a new
 * flow supersedes every pending start and stops the active server; a cancel or
 * result carrying an old flow id must not touch the newer flow.
 */
export interface SignInFlowHandle {
  readonly flowId: string;
  stop: () => void;
}

export class SignInFlowController {
  private active: SignInFlowHandle | null = null;
  private generation = 0;

  /** Reserve the next flow attempt, stopping whatever was active before. */
  beginAttempt(): number {
    this.generation += 1;
    const previous = this.active;
    this.active = null;
    previous?.stop();
    return this.generation;
  }

  /** Whether a flow attempt is still the newest one. */
  isCurrentAttempt(attempt: number): boolean {
    return attempt === this.generation;
  }

  /** Install a started flow only when its attempt is still the newest one. */
  activate(attempt: number, handle: SignInFlowHandle): boolean {
    if (attempt !== this.generation) {
      handle.stop();
      return false;
    }
    this.active = handle;
    return true;
  }

  /**
   * Cancel the active flow (or an in-progress attempt when no id is given), or
   * only the flow whose id matches. Returns whether something was stopped.
   */
  cancel(flowId?: string): boolean {
    if (flowId !== undefined) {
      if (this.active?.flowId !== flowId) return false;
      const current = this.active;
      this.active = null;
      this.generation += 1;
      current.stop();
      return true;
    }
    this.generation += 1;
    const previous = this.active;
    this.active = null;
    previous?.stop();
    return previous !== null;
  }

  /** Consume a result only when it belongs to the currently active flow. */
  take(flowId: string): SignInFlowHandle | null {
    if (this.active?.flowId !== flowId) return null;
    const current = this.active;
    this.active = null;
    return current;
  }
}
