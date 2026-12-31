/**
 * A row that moved or vanished takes the focus with it; this puts it somewhere sensible, on the
 * first of the places that is on screen.
 */
export function restoreLostFocus(...selectors: readonly string[]): void {
  requestAnimationFrame(() => {
    for (const selector of selectors) {
      if (document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>(selector)?.focus();
    }
  });
}
