export function ancestorChain(
  parentById: ReadonlyMap<string, string | null>,
  nodeId: string,
): string[] {
  const chain: string[] = [];
  const visited = new Set<string>([nodeId]);
  let current = parentById.get(nodeId) ?? null;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    chain.push(current);
    current = parentById.get(current) ?? null;
  }
  return chain;
}

export function wouldCreateCycle(
  parentById: ReadonlyMap<string, string | null>,
  nodeId: string,
): boolean {
  const visited = new Set<string>();
  let current = parentById.get(nodeId) ?? null;
  while (current !== null) {
    if (current === nodeId || visited.has(current)) {
      return true;
    }
    visited.add(current);
    current = parentById.get(current) ?? null;
  }
  return false;
}

export function collectSubtreeIds(
  parentById: ReadonlyMap<string, string | null>,
  rootId: string,
): string[] {
  const children = new Map<string, string[]>();
  for (const [id, parentId] of parentById) {
    if (parentId === null) {
      continue;
    }
    const list = children.get(parentId) ?? [];
    list.push(id);
    children.set(parentId, list);
  }
  for (const list of children.values()) {
    list.sort();
  }

  const result: string[] = [rootId];
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    for (const child of children.get(current) ?? []) {
      if (!visited.has(child)) {
        visited.add(child);
        result.push(child);
        queue.push(child);
      }
    }
  }
  return result;
}
