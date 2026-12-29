/** jsdom has no layout and no clipboard. The editor asks for both, but needs no real answer. */
export function stubLayout(): void {
  if (typeof document === 'undefined') return;
  const box = (): DOMRect => new DOMRect(0, 0, 0, 0);
  const boxes = (): DOMRect[] => [];
  Object.assign(Range.prototype, { getClientRects: boxes, getBoundingClientRect: box });
  Object.assign(Text.prototype, { getClientRects: boxes });
  Object.assign(Element.prototype, { scrollIntoView: () => undefined });
  Object.assign(document, { elementFromPoint: () => null });
  Object.assign(globalThis, {
    ClipboardEvent: class extends Event {
      readonly clipboardData = null;
    },
  });
}
