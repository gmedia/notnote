/** Above this a browser refuses a request that should outlive its page. */
const KEEPALIVE_LIMIT = 60_000;

export interface PageExit {
  /** `fetch` for saves: one that starts while the tab goes away is allowed to finish. */
  readonly fetch: typeof fetch;
  /** Calls `flush` before the page is hidden, and `save` for Ctrl+S or Cmd+S. */
  listen(flush: () => void, save: () => void): () => void;
  /** The user is back, so saves are ordinary requests again. */
  stay(): void;
}

export function createPageExit(): PageExit {
  let isLeaving = false;
  return {
    fetch: (input, init) => {
      const isSmall = typeof init?.body === 'string' && init.body.length < KEEPALIVE_LIMIT;
      return globalThis.fetch(input, isLeaving && isSmall ? { ...init, keepalive: true } : init);
    },
    stay: () => {
      isLeaving = false;
    },
    listen(flush, save) {
      const leave = (): void => {
        isLeaving = true;
        flush();
      };
      const onVisibility = (): void => {
        if (document.visibilityState === 'hidden') leave();
        else isLeaving = false;
      };
      const onKeyDown = (event: KeyboardEvent): void => {
        const isSaveKey = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
        if (!isSaveKey || event.key.toLowerCase() !== 's') return;
        // Without this the browser offers to save the document as a file.
        event.preventDefault();
        save();
      };
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('beforeunload', leave);
      window.addEventListener('pagehide', leave);
      window.addEventListener('keydown', onKeyDown);
      return () => {
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('beforeunload', leave);
        window.removeEventListener('pagehide', leave);
        window.removeEventListener('keydown', onKeyDown);
      };
    },
  };
}
