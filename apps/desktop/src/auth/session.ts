/** The new workbench's re-export of the shared account session record. */

export {
  SESSION_STORAGE_KEY,
  WAKE_RETRY_DELAYS_MS,
  clearSession,
  isWakeTimerJump,
  parseSession,
  readSession,
  saveSession,
  sessionNeedsRefresh,
  sessionRefreshDelayMs,
  startSessionRefreshLoop,
  wakeRefreshDelayMs,
} from "@sciencediscovery/account-session";
export type { ReadableStorage, UserSession } from "@sciencediscovery/account-session";
