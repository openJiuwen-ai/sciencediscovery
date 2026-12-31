// [3175] Bounded startup/recovery awaits and attempt generations.
//
// The desktop startup flow used to await bootstrap/pre-flight promises with no
// overall deadline. A promise that never settles left the loading page on
// "正在连接后端…" forever: runStartupFlow only catches rejections, and a hang
// produces none. These pure helpers add a deadline and a generation guard so a
// timed-out attempt can surface the visible error state while its late
// continuation/retry cannot clobber a newer attempt.

export class DeadlineExceededError extends Error {
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "DeadlineExceededError";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Race `work` against a deadline. The timer is cleared when `work` settles
 * first. If the deadline wins, the losing work is still observed (so a late
 * rejection cannot surface as an unhandled rejection) but its completion is
 * ignored by the caller.
 */
export async function withDeadline<T>(
  label: string,
  timeoutMs: number,
  work: Promise<T>,
): Promise<T> {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      reject(new DeadlineExceededError(label, budget));
    }, budget);
  });
  // Late rejection of a losing work promise must not become unhandled.
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * One overall budget shared by every pre-health await of a startup attempt.
 * Remaining time (not a fresh budget per await) keeps the whole flow bounded.
 */
export class StartupDeadline {
  readonly label: string;
  readonly timeoutMs: number;
  private readonly endsAt: number;
  private readonly now: () => number;

  constructor(
    label: string,
    timeoutMs: number,
    now: () => number = Date.now,
  ) {
    this.label = label;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.endsAt = now() + timeoutMs;
  }

  remainingMs(): number {
    return Math.max(0, this.endsAt - this.now());
  }

  expired(): boolean {
    return this.remainingMs() <= 0;
  }

  run<T>(step: string, work: Promise<T>): Promise<T> {
    return withDeadline(`${this.label}:${step}`, this.remainingMs(), work);
  }
}

/**
 * Generation guard for startup attempts. `expire` retires an attempt after a
 * timeout so its late continuation is ignored while the in-flight marker stays
 * set until `finish` (retry cannot start while the failure is being surfaced).
 * `finish` only clears the marker when the caller still owns the active
 * attempt, so an old attempt can never clear a user retry's in-flight flag.
 */
export class AttemptGuard {
  private generation = 0;
  private active: number | null = null;

  begin(): number {
    this.generation += 1;
    this.active = this.generation;
    return this.generation;
  }

  isCurrent(attempt: number): boolean {
    return attempt === this.generation;
  }

  expire(attempt: number): boolean {
    if (attempt !== this.generation) return false;
    this.generation += 1;
    return true;
  }

  finish(attempt: number): boolean {
    if (this.active !== attempt) return false;
    this.active = null;
    if (this.generation === attempt) this.generation += 1;
    return true;
  }

  get inFlight(): boolean {
    return this.active !== null;
  }
}
