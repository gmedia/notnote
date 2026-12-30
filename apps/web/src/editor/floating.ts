export interface Box {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export interface FloatingInput {
  /** What the element belongs to. All boxes have the same origin. */
  readonly anchor: Box;
  readonly size: { readonly width: number; readonly height: number };
  /** The area that the element must not leave, except downwards. */
  readonly bounds: Box;
  readonly prefer: 'above' | 'below';
}

const GAP = 6;

/** Puts an element next to its anchor. It goes to the other side if it would leave the bounds. */
export function placeFloating({ anchor, size, bounds, prefer }: FloatingInput): {
  readonly top: number;
  readonly left: number;
} {
  const above = anchor.top - size.height - GAP;
  const below = anchor.top + anchor.height + GAP;
  const fitsAbove = above >= bounds.top;
  const fitsBelow = below + size.height <= bounds.top + bounds.height;
  const useAbove = prefer === 'above' ? fitsAbove : !fitsBelow && fitsAbove;
  const right = bounds.left + Math.max(bounds.width - size.width, 0);
  return {
    top: useAbove ? above : below,
    left: Math.max(bounds.left, Math.min(anchor.left, right)),
  };
}
