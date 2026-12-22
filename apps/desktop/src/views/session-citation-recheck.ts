/** Session-scoped citation recheck. History "Check again" notifies the open
 *  continue panel to drop stale preview and citations, then re-read the child
 *  receipt. Listeners ignore other sessions. There is no polling. */

type Listener = (sessionId: string) => void;

const listeners = new Set<Listener>();

export function requestSessionCitationRecheck(sessionId: string): void {
  for (const listener of listeners) listener(sessionId);
}

export function subscribeSessionCitationRecheck(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
