/** Puts an item at a position. Returns the same list if nothing changes. */
export function moveItem(ids: readonly string[], id: string, to: number): readonly string[] {
  const from = ids.indexOf(id);
  const target = Math.min(Math.max(to, 0), ids.length - 1);
  if (from === -1 || from === target) return ids;
  const next = ids.filter((item) => item !== id);
  next.splice(target, 0, id);
  return next;
}

/** The position of a dragged item that is dropped before or after another one. */
export function dropIndex(
  ids: readonly string[],
  draggedId: string,
  overId: string,
  isAfter: boolean,
): number {
  if (draggedId === overId) return ids.indexOf(draggedId);
  const others = ids.filter((id) => id !== draggedId);
  return others.indexOf(overId) + (isAfter ? 1 : 0);
}
