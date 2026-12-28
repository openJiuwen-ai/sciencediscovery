/**
 * Account overview for the signed-in HUAWEI ID.
 *
 * Everything here is derived from the account service: credits are the ledger's
 * balance, usage comes from settled model calls, and devices are live sessions.
 * The page never computes a second balance, and it never shows money.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  AccountApiError,
  accountsConfigured,
  fetchAccountMe,
  fetchAccountUsage,
  huaweiSignInUrl,
  listAccountLedgerAll,
  listAccountSessions,
  MAX_LEDGER_ROWS,
  revokeAccountDevice,
  updateAccountProfile,
  type AccountLedgerRow,
  type AccountSessionRow,
  type AccountUsageRecord,
} from "../auth/account.js";
import { useLanguage } from "../app/use-language.js";
import { browserSignInAvailable, startBrowserSignIn, type BrowserSignInFlow } from "../auth/browser-signin.js";
import { ensureFreshAccountSession } from "../auth/session-refresh.js";
import { recoverDeniedSession } from "../auth/run-session.js";
import type { UserSession } from "../auth/session.js";
import { TEXT } from "../text.js";
import {
  bizLabel,
  formatAccountCredits,
  formatAccountNumber,
  formatAccountTime,
  formatAccountTokens,
} from "./account-format.js";
import { SidebarToggle } from "./SidebarToggle.js";

type Filter = "all" | "earned" | "spent";

interface Props {
  account: UserSession;
  onAccountChange: (account: UserSession) => void;
  onSignOut: () => void;
  /** The sidebar's fold control, so this page shares the shell's navigation. */
  onToggleSidebar?: () => void;
  sidebarOpen?: boolean;
}

const WEEK_DAYS = 7;
const DAY_MS = 86_400_000;
const PAGE_SIZES = [10, 30, 50, 100] as const;
/** The reader's page size, kept on this device. */
const PAGE_SIZE_STORAGE_KEY = "sciencediscovery-account-page-size";

function readStoredPageSize(): number {
  try {
    const stored = Number(globalThis.localStorage?.getItem(PAGE_SIZE_STORAGE_KEY));
    return (PAGE_SIZES as readonly number[]).includes(stored) ? stored : PAGE_SIZES[0];
  } catch {
    return PAGE_SIZES[0];
  }
}

function storePageSize(size: number): void {
  try {
    globalThis.localStorage?.setItem(PAGE_SIZE_STORAGE_KEY, String(size));
  } catch {
    // Local preference only; blocked storage must not break the page.
  }
}

function matchesFilter(row: AccountLedgerRow, filter: Filter): boolean {
  return filter === "all" || (filter === "earned" ? row.delta > 0 : row.delta < 0);
}

function chinaDay(offset = 0, now = Date.now()): string {
  return new Date(now + offset * DAY_MS).toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

/** The three credit figures the summary reads, derived from the same
 *  milli-credit integers so they always add up: available + spent = earned.
 *  The server reports `totalSpent` too, but an in-flight call holds credits the
 *  balance no longer shows; deriving the spend from earned − available makes
 *  the page's arithmetic true at every moment, which is what the summary is
 *  for. Rounding happens once, on display, so the error cannot exceed the
 *  milli-credit unit. */
export interface CreditTotals {
  available: number;
  earned: number;
  spent: number;
}

export function creditTotals(balanceMilli: number, earnedMilli: number): CreditTotals {
  return {
    available: balanceMilli / 1000,
    earned: earnedMilli / 1000,
    spent: Math.max(0, earnedMilli - balanceMilli) / 1000,
  };
}

/** The ledger's day keys and the server's reward day are both China-local;
 *  comparing against the UTC date of `createdAt` misreads 00:00–08:00. */
function chinaDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

export interface RewardProgress {
  /** Slots that are already paid for, counted from day one. */
  doneDays: number;
  /** The slot to mark as the current day; -1 when this cycle is complete. */
  todaySlot: number;
  /** Consecutive check-ins still needed after the highlighted day. */
  remaining: number;
}

/**
 * The seven-day strip's state.
 *
 * `streak` is the run of consecutive days ending at the latest check-in. Today's
 * reward is already a ledger row, so the run counts it: four consecutive days
 * mean days 1–4 are done and the fourth slot is the one to mark. Highlighting
 * `cycle` instead would point at day five while the hint still says three days
 * are missing.
 */
export function rewardProgress(streak: number, checkedInToday: boolean): RewardProgress {
  const cycle = streak % WEEK_DAYS;
  const doneDays = checkedInToday ? (cycle === 0 && streak > 0 ? WEEK_DAYS : cycle) : cycle;
  // The hint counts the days after the highlighted one, so every pending state
  // keeps the invariant todaySlot + 1 + remaining === 7. A fresh account has
  // today as day one and needs six more days; a finished seventh day starts a
  // new cycle and needs seven again.
  const remaining = doneDays === WEEK_DAYS
    ? WEEK_DAYS
    : WEEK_DAYS - doneDays - (checkedInToday ? 0 : 1);
  return { doneDays, todaySlot: checkedInToday ? doneDays - 1 : doneDays, remaining };
}

/**
 * The streak the seven-day strip should follow.
 *
 * `streak` describes the run ending at `lastDate`. A run that ended before
 * yesterday is already broken: the next check-in starts at day one, so showing
 * the old run's progress would promise a bonus that is further away. Older
 * services omit `streak`; their accumulated total is the only number available
 * and stays the fallback.
 */
export function stripStreak(
  summary: { total: number; lastDate: string | null; streak?: number } | undefined,
  today: string,
  yesterday: string,
  ledgerCheckins: number,
): number {
  if (!summary) return ledgerCheckins;
  if (summary.streak === undefined) return summary.total;
  return summary.lastDate === today || summary.lastDate === yesterday ? summary.streak : 0;
}

export function AccountPage({
  account,
  onAccountChange,
  onSignOut,
  onToggleSidebar,
  sidebarOpen = true,
}: Props) {
  // The credit figures, times and business-type labels below are formatted from
  // `TEXT`, so a language switch has to re-render this page (#1394).
  useLanguage();
  const [ledger, setLedger] = useState<AccountLedgerRow[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(() => readStoredPageSize());
  const [jump, setJump] = useState("");
  const [sessions, setSessions] = useState<AccountSessionRow[]>([]);
  const [records, setRecords] = useState<AccountUsageRecord[]>([]);
  /** Milli-credit figures from the latest successful server read, so the
   *  summary derives additive totals (see `creditTotals`). Undefined until a
   *  read succeeds, so the cached session balance never stands in for the
   *  server's earned/spent figures or a token estimate (#2894). */
  const [credit, setCredit] = useState<{ balance: number; earned: number }>();
  const [ledgerCapped, setLedgerCapped] = useState(false);
  /** The service's own count of daily check-ins. Counting the loaded ledger page
   *  instead loses today's row once enough newer usage rows fill it. */
  const [checkinSummary, setCheckinSummary] = useState<{ total: number; lastDate: string | null; streak?: number }>();
  const [filter, setFilter] = useState<Filter>("all");
  const [openRecord, setOpenRecord] = useState<number>();
  const [editingName, setEditingName] = useState(false);
  const [name, setName] = useState(account.displayName);
  const [nameError, setNameError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  // The merged record is built from the latest account, but the read itself
  // only depends on the token: depending on the object would make every
  // `onAccountChange` trigger another round of requests.
  const accountRef = useRef(account);
  accountRef.current = account;
  // The callbacks are read through refs for the same reason. A caller whose
  // own handlers change identity (the shell's do, whenever the workspace
  // updates) must not turn this page's one load into a polling loop that
  // blanks the ledger every few seconds.
  const onAccountChangeRef = useRef(onAccountChange);
  onAccountChangeRef.current = onAccountChange;
  const onSignOutRef = useRef(onSignOut);
  onSignOutRef.current = onSignOut;
  const accessToken = account.accessToken;
  /** Monotonic round id: a response from an older token/generation must not
   *  update the page, merge into the current account, or sign anyone out. */
  const loadGeneration = useRef(0);

  // The whole ledger arrives in one read; paging is local from here.

  const load = useCallback(async (roundAccount: UserSession, roundAccessToken: string) => {
    const generation = ++loadGeneration.current;
    // The props may already carry a newer session before React runs the next
    // effect; matching both the round id and its token catches that gap too.
    const isCurrentRound = () =>
      loadGeneration.current === generation && accountRef.current.accessToken === roundAccessToken;
    setError("");
    // A reload (including a new access token) starts without a current server
    // snapshot; only a successful response below makes the figures available.
    setCredit(undefined);
    try {
      const [me, ledgerPage, sessionPage, usage] = await Promise.all([
        fetchAccountMe(roundAccessToken),
        listAccountLedgerAll(roundAccessToken),
        listAccountSessions(roundAccessToken),
        fetchAccountUsage(roundAccessToken),
      ]);
      if (!isCurrentRound()) return;
      const current = accountRef.current;
      onAccountChangeRef.current({
        ...current,
        avatarUrl: me.user.avatarUrl ?? undefined,
        balanceCredits: me.credit.balanceCredits,
        displayName: me.user.displayName?.trim() || current.displayName,
        email: me.user.email?.trim() || undefined,
      });
      const capped = ledgerPage.items.length >= MAX_LEDGER_ROWS;
      setLedgerCapped(capped);
      setLedger(ledgerPage.items);
      setSessions(sessionPage.items);
      setRecords(usage.records);
      // The summary reads milli-credits from the same response as the balance,
      // so the three figures cannot come from different snapshots.
      setCredit({ balance: me.credit.balance, earned: me.credit.totalEarned });
      setCheckinSummary(me.checkins);
    } catch (reason) {
      if (!isCurrentRound()) return;
      if (reason instanceof AccountApiError && reason.denied) {
        // An access token lives 15 minutes. A page that was suspended can load
        // with an expired one; refresh before treating the account as revoked.
        // Match the rejected token, not the latest props: a late 401 from an
        // old round must not touch or replay the refreshed session.
        const next = await recoverDeniedSession(roundAccount, (current) =>
          ensureFreshAccountSession(current, { force: { rejectedAccessToken: roundAccessToken } }),
        );
        if (!isCurrentRound()) return;
        if (next) {
          onAccountChangeRef.current(next);
          return;
        }
        onSignOutRef.current();
      } else {
        setError(reason instanceof Error ? reason.message : TEXT.account.loadFailed);
      }
    }
  }, []);

  useEffect(() => {
    void load(accountRef.current, accessToken);
  }, [accessToken, load]);

  useEffect(() => () => {
    // A response that lands after the page unmounts belongs to no visible round.
    loadGeneration.current += 1;
  }, []);

  // The page shows one spend figure, and it is the one the user can check:
  // everything granted minus what is still available. Summing the loaded
  // ledger rows would stop at the page size and disagree with itself. Both
  // operands come from `creditTotals`, so available + spent = earned holds to
  // the milli-credit, and display rounding cannot move it past 0.001.
  const totals = credit ? creditTotals(credit.balance, credit.earned) : undefined;
  const tokenEstimate = totals ? totals.available * 40_000 : undefined;
  const today = chinaDay();
  const yesterday = chinaDay(-1);
  const checkedInToday = checkinSummary
    ? checkinSummary.lastDate === today
    : ledger.some((row) => row.bizType === "CHECKIN" && chinaDate(row.createdAt) === today);
  // Seven slots name the reward each consecutive day pays. Day one is the
  // registration grant plus the first daily reward; the seventh adds 50.
  // The streak comes from the service when it offers one; a run that ended
  // before yesterday is over, so the strip starts again at day one.
  const ledgerCheckins = ledger.filter((row) => row.bizType === "CHECKIN").length;
  const streak = stripStreak(checkinSummary, today, yesterday, ledgerCheckins);
  const { doneDays, todaySlot, remaining } = rewardProgress(streak, checkedInToday);

  const filteredAll = useMemo(
    () => ledger.filter((row) => matchesFilter(row, filter)),
    [filter, ledger],
  );

  // Every row is already here, so the page count is known immediately.
  const pageCount = Math.max(1, Math.ceil(filteredAll.length / pageSize));
  const pageRows = filteredAll.slice((page - 1) * pageSize, page * pageSize);
  const hasNext = filteredAll.length > page * pageSize;

  // A filter change starts a new list, and a shorter ledger pulls the reader
  // back to a page that exists.
  useEffect(() => {
    setPage(1);
  }, [filter]);
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  const goToPage = (target: number) => {
    const next = Math.max(1, Math.floor(target));
    setPage(Math.min(next, pageCount));
  };
  const jumpToPage = () => {
    const target = Number(jump);
    if (Number.isFinite(target) && target >= 1) goToPage(target);
    setJump("");
  };

  async function saveName(): Promise<void> {
    const next = name.trim();
    if (next.length < 1 || next.length > 24) {
      setNameError(TEXT.account.nameInvalid);
      return;
    }
    setBusy(true);
    setNameError("");
    try {
      // One press, one write: the server is the record of the name, so a later
      // sign-in (which re-sends the HUAWEI profile) keeps this value.
      const user = await updateAccountProfile(accessToken, { displayName: next });
      onAccountChange({ ...accountRef.current, displayName: user.displayName?.trim() || next });
      setName(next);
      setEditingName(false);
      setNotice(TEXT.account.saved);
    } catch (reason) {
      setNameError(reason instanceof Error ? reason.message : TEXT.account.saveFailed);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(session: AccountSessionRow): Promise<void> {
    if (session.current) return;
    setBusy(true);
    try {
      await revokeAccountDevice(account.accessToken, session.id);
      setSessions((items) => items.filter((item) => item.id !== session.id));
      setNotice(TEXT.account.deviceRevoked);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : TEXT.account.deviceRevokeFailed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`account-page${sidebarOpen ? "" : " is-sidebar-collapsed"}`}>
      {sidebarOpen || !onToggleSidebar ? null : (
        <div className="account-topbar">
          <SidebarToggle onClick={onToggleSidebar} open={false} />
        </div>
      )}

      <div className="account-scroll">
        <header className="account-hero">
          <div className="account-hero-person">
            <span aria-hidden="true" className="account-hero-avatar">
              {account.avatarUrl ? <img alt="" src={account.avatarUrl} /> : account.displayName.trim().slice(0, 1).toUpperCase()}
            </span>
            <p className="account-eyebrow">{TEXT.account.eyebrow}</p>
          </div>
          <div className="account-hero-name">
            {editingName ? (
              // A form, so Enter submits the same write; the button calls it
              // directly. Either gesture is one press, one request.
              <form
                className="account-name-editor"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!busy) void saveName();
                }}
              >
                <input
                  autoFocus
                  className="field-input account-name-input"
                  maxLength={24}
                  onChange={(event) => { setName(event.target.value); setNameError(""); }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      setEditingName(false);
                      setName(account.displayName);
                      setNameError("");
                    }
                  }}
                  value={name}
                />
                <button
                  className="account-save"
                  disabled={busy || name.trim() === account.displayName || name.trim().length < 1}
                  onClick={() => {
                    if (!busy) void saveName();
                  }}
                  type="button"
                >
                  {TEXT.account.saveShort}
                </button>
              </form>
            ) : (
              <div className="account-name-view">
                <h1>{account.displayName}</h1>
                <button
                  aria-label={TEXT.account.editName}
                  className="account-name-edit"
                  onClick={() => {
                    setName(account.displayName);
                    setNameError("");
                    setEditingName(true);
                  }}
                  title={TEXT.account.editName}
                  type="button"
                >
                  <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="15">
                    <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z" />
                  </svg>
                </button>
              </div>
            )}
            {nameError ? <small className="account-field-error">{nameError}</small> : null}
          </div>
        </header>

        {error ? <p className="account-error" role="alert">{error}</p> : null}
        {notice ? <p className="account-notice" role="status">{notice}</p> : null}

        <section className="account-metrics">
          <div className="account-metric is-primary">
            <span>{TEXT.account.available}</span>
            <strong>{totals ? formatAccountCredits(totals.available, TEXT) : TEXT.account.unavailable}</strong>
            <small>{TEXT.account.creditsUnit}</small>
          </div>
          <div className="account-metric">
            <span>{TEXT.account.tokenEstimate}</span>
            <strong>{tokenEstimate === undefined ? TEXT.account.unavailable : formatAccountTokens(tokenEstimate, TEXT)}</strong>
            <small>{TEXT.account.tokensUnit}</small>
          </div>
          <div className="account-metric">
            <span>{TEXT.account.earned}</span>
            <strong>{totals ? formatAccountCredits(totals.earned, TEXT) : TEXT.account.unavailable}</strong>
          </div>
          <div className="account-metric">
            <span>{TEXT.account.spent}</span>
            <strong>{totals ? formatAccountCredits(totals.spent, TEXT) : TEXT.account.unavailable}</strong>
          </div>
        </section>

        <section className="account-section">
          <div className="account-section-head">
            <h2>{TEXT.account.rewardTitle}</h2>
            <span>{checkedInToday ? TEXT.account.rewardToday : TEXT.account.rewardPending}</span>
          </div>
          <div className="account-reward-days">
            {Array.from({ length: WEEK_DAYS }, (_, index) => (
              <div className={`account-reward-day${index < doneDays ? " is-done" : ""}${index === todaySlot ? " is-today" : ""}`} key={index}>
                <span>{TEXT.account.day(index + 1)}</span>
                <strong>{index === 0 ? 600 : index === 6 ? "+50" : 100}</strong>
              </div>
            ))}
          </div>
          <p className="account-hint">{TEXT.account.rewardHint(remaining)}</p>
        </section>

        <section className="account-section">
          <div className="account-section-head">
            <h2>{TEXT.account.ledgerTitle}</h2>
            <div className="account-filter" role="group" aria-label={TEXT.account.ledgerTitle}>
              {(["all", "earned", "spent"] as const).map((item) => (
                <button aria-pressed={filter === item} className={filter === item ? "active" : ""} key={item} onClick={() => setFilter(item)} type="button">
                  {TEXT.account.filter[item]}
                </button>
              ))}
            </div>
          </div>
          <div className="account-ledger">
            {filteredAll.length === 0 ? <p className="account-empty">{TEXT.account.ledgerEmpty}</p> : null}
            {pageRows.map((row) => {
              const usage = records.find((record) => record.createdAt === row.createdAt && record.creditsUsed === -row.delta);
              return (
                <div className="account-ledger-group" key={row.id}>
                  <button
                    className="account-ledger-row"
                    disabled={!usage}
                    onClick={() => setOpenRecord((current) => current === row.id ? undefined : row.id)}
                    type="button"
                  >
                    <span className="account-ledger-type">{bizLabel(row.bizType, TEXT)}<small>{formatAccountTime(row.createdAt, TEXT)}</small></span>
                    <span className={`account-ledger-delta${row.delta > 0 ? " is-plus" : ""}`}>{row.delta > 0 ? "+" : ""}{formatAccountCredits(row.deltaCredits, TEXT)}</span>
                    <span className="account-ledger-balance">{TEXT.account.afterBalance(formatAccountCredits(row.balanceAfterCredits, TEXT))}</span>
                  </button>
                  {usage && openRecord === row.id ? (
                    <div className="account-ledger-detail">
                      <span>{TEXT.account.model} <strong>{usage.model}</strong></span>
                      <span>{TEXT.account.input} {formatAccountNumber(usage.inputTokens, TEXT)}</span>
                      <span>{TEXT.account.cached} {formatAccountNumber(usage.cachedTokens, TEXT)}</span>
                      <span>{TEXT.account.output} {formatAccountNumber(usage.outputTokens, TEXT)}</span>
                      <span>{TEXT.account.latency} {usage.latencyMs === null ? "—" : `${usage.latencyMs} ms`}</span>
                      <span>{TEXT.account.tokensTotal} {formatAccountNumber(usage.inputTokens + usage.outputTokens, TEXT)}</span>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="account-pager">
            <label className="account-page-size">
              {TEXT.account.perPage}
              <select
                onChange={(event) => {
                  const size = Number(event.target.value);
                  setPageSize(size);
                  storePageSize(size);
                  setPage(1);
                }}
                value={pageSize}
              >
                {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
              {TEXT.account.perPageUnit}
            </label>
            <span className="account-page-status">
              {TEXT.account.pageOf(page, pageCount)}
            </span>
            <div className="account-page-nav">
              <button disabled={page <= 1} onClick={() => goToPage(page - 1)} type="button">{TEXT.account.prevPage}</button>
              <button disabled={!hasNext} onClick={() => goToPage(page + 1)} type="button">{TEXT.account.nextPage}</button>
              <label className="account-page-jump">
                {TEXT.account.jumpTo}
                <input
                  min={1}
                  onChange={(event) => setJump(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") jumpToPage();
                  }}
                  type="number"
                  value={jump}
                />
                {TEXT.account.jumpUnit}
                <button onClick={jumpToPage} type="button">{TEXT.account.jump}</button>
              </label>
            </div>
          </div>
          {ledgerCapped ? <p className="account-hint">{TEXT.account.ledgerCapped(MAX_LEDGER_ROWS)}</p> : null}
        </section>

        <section className="account-section">
          <div className="account-section-head"><h2>{TEXT.account.devicesTitle}</h2></div>
          <div className="account-devices">
            {sessions.filter((session) => !session.revokedAt && (session.current || session.online)).map((session) => (
              <div className="account-device" key={session.id}>
                <span className="account-device-name">
                  {session.platformLabel}
                  {session.current ? <em>{TEXT.account.currentDevice}</em> : null}
                </span>
                <span className="account-device-meta">{TEXT.account.signedInAt(formatAccountTime(session.createdAt, TEXT))}</span>
                {session.current
                  ? null
                  : <button className="account-secondary" disabled={busy} onClick={() => void revoke(session)} type="button">{TEXT.account.revokeDevice}</button>}
              </div>
            ))}
          </div>
        </section>

        <footer className="account-footer">
          <button className="account-signout" onClick={onSignOut} type="button">{TEXT.account.signOut}</button>
        </footer>
      </div>
    </div>
  );
}

/**
 * The account surface while nobody is signed in: a grey avatar and the one
 * action that changes that. The workspace stays behind it — a custom-model
 * workspace keeps working without an account, and signing in can wait.
 */
export function SignedOutAccount({ pending = false, onClose, onBrowserSignIn, onSignedIn }: {
  pending?: boolean;
  onClose?: () => void;
  /** Exchange a ticket from the system-browser sign-in. Rejects on failure. */
  onBrowserSignIn: (ticket: string) => Promise<{ session: UserSession; localToken: string }>;
  /** Adopt the settled session: the panel swaps straight to the account details.
   *  The install-time config page is the only place that stops on a success
   *  summary — here the panel is already the account surface. Awaited, so the
   *  pending state lasts until the session is really adopted. */
  onSignedIn: (session: UserSession, localToken: string) => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /** True once the ticket is being exchanged: the browser leg has finished, so
   *  there is nothing left for the reader to cancel. */
  const [exchanging, setExchanging] = useState(false);
  const flow = useRef<BrowserSignInFlow | null>(null);
  // Leaving the panel abandons a browser sign-in that has not called back yet.
  useEffect(() => () => { flow.current?.cancel(); }, []);

  async function startSignIn(): Promise<void> {
    if (!accountsConfigured()) return;
    setFailed(false);
    if (!browserSignInAvailable()) {
      // Plain browser (web build, SPA dev server): keep the same-window
      // redirect that the app settles from `?account=1` and the fragment.
      window.location.assign(huaweiSignInUrl(`${window.location.origin}/?account=1`));
      return;
    }
    setBusy(true);
    const current = startBrowserSignIn((callbackUrl) => huaweiSignInUrl(callbackUrl));
    flow.current = current;
    const result = await current.result;
    flow.current = null;
    if (result === null) {
      setBusy(false);
      return;
    }
    if (!result.ticket) {
      setBusy(false);
      setFailed(true);
      return;
    }
    setExchanging(true);
    try {
      const settled = await onBrowserSignIn(result.ticket);
      await onSignedIn(settled.session, settled.localToken);
    } catch {
      setFailed(true);
    } finally {
      setExchanging(false);
      setBusy(false);
    }
  }

  const waiting = pending || busy;

  /** Abandon a system-browser sign-in that has not called back yet: the panel
   *  returns to its signed-out state, which still offers both ways forward. */
  function cancelSignIn(): void {
    flow.current?.cancel();
    flow.current = null;
    setBusy(false);
    setFailed(false);
  }

  return (
    <div className="account-page">
      {onClose ? (
        // Paying a visit to the account page must not strand a workspace that
        // needs no account, so the way back is on the page itself.
        <div className="account-topbar">
          <button className="account-back" onClick={onClose} type="button">{TEXT.account.back}</button>
        </div>
      ) : null}
      <div className="account-scroll">
        <div className="account-signedout">
          <span className="account-hero-avatar is-guest" aria-hidden="true">
            <svg
              fill="none"
              height="28"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.6"
              viewBox="0 0 24 24"
              width="28"
            >
              <circle cx="12" cy="8" r="3.4" />
              <path d="M5.5 19.2c.9-3 3.4-4.7 6.5-4.7s5.6 1.7 6.5 4.7" />
            </svg>
          </span>
          {waiting ? (
            // The HUAWEI sign-in is in flight: the browser is open, or the
            // callback is being exchanged.
            <>
              <p className="account-signin-pending">
                <span className="login-spinner" aria-hidden="true" />
                {TEXT.login.verifying}
              </p>
              {busy && !exchanging ? (
                <button className="account-secondary" onClick={cancelSignIn} type="button">
                  {TEXT.login.cancelSignIn}
                </button>
              ) : null}
            </>
          ) : failed ? (
            <div className="account-signin-failed">
              <p className="account-signin-notice" role="status">{TEXT.login.browserFailed}</p>
              <button className="login-huawei-button account-signin" onClick={() => void startSignIn()} type="button">
                <span className="login-huawei-mark" aria-hidden="true">ID</span>{TEXT.login.retry}
              </button>
            </div>
          ) : accountsConfigured() ? (
            <button
              className="login-huawei-button account-signin"
              onClick={() => void startSignIn()}
              type="button"
            >
              <span className="login-huawei-mark" aria-hidden="true">ID</span>{TEXT.login.huaweiButton}
            </button>
          ) : (
            // No account-service base in this build: the panel says so instead of
            // navigating to a path this app's own static host would answer with
            // the SPA, which reloads the workspace with nothing to show for it.
            <p className="account-signin-notice" role="status">{TEXT.login.accountServiceMissing}</p>
          )}
        </div>
      </div>
    </div>
  );
}
