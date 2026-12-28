export interface BlockOrderNode {
  readonly key: string;
  readonly parentKey: string | null;
  readonly position: number;
  readonly type: string;
}

export interface InvalidBlockOrderItem {
  readonly node: BlockOrderNode;
  readonly reason: 'missing-parent' | 'cycle';
}

export interface BlockInsertionPlan {
  readonly ordered: readonly BlockOrderNode[];
  readonly invalid: readonly InvalidBlockOrderItem[];
}

function compareBlockOrderNodes(a: BlockOrderNode, b: BlockOrderNode): number {
  if (a.position !== b.position) {
    return a.position - b.position;
  }
  if (a.key < b.key) {
    return -1;
  }
  if (a.key > b.key) {
    return 1;
  }
  return 0;
}

/**
 * Plans a deterministic parent-before-child insertion order for block nodes.
 * Invalid input throws Error for blank keys, blank parent keys, self-parenting,
 * duplicate keys, invalid positions, and non-string types. Missing parents and
 * parent cycles of two or more nodes are reported in invalid instead.
 */
export function planBlockInsertionOrder(nodes: readonly BlockOrderNode[]): BlockInsertionPlan {
  const byKey = new Map<string, BlockOrderNode>();

  for (const node of nodes) {
    if (typeof node.key !== 'string' || node.key.trim() === '') {
      throw new Error('block key must be a non-empty string');
    }
    if (
      typeof node.position !== 'number' ||
      !Number.isInteger(node.position) ||
      node.position < 0
    ) {
      throw new Error('block position must be a non-negative integer');
    }
    if (typeof node.type !== 'string') {
      throw new Error('block type must be a string');
    }
    if (node.parentKey !== null) {
      if (typeof node.parentKey !== 'string' || node.parentKey.trim() === '') {
        throw new Error('block parentKey must be null or a non-empty string');
      }
      if (node.parentKey === node.key) {
        throw new Error('block cannot be its own parent');
      }
    }
    byKey.set(node.key, node);
  }

  if (byKey.size !== nodes.length) {
    throw new Error('duplicate block key in input');
  }

  const childrenByParent = new Map<string, BlockOrderNode[]>();
  for (const node of nodes) {
    if (node.parentKey !== null) {
      let children = childrenByParent.get(node.parentKey);
      if (children === undefined) {
        children = [];
        childrenByParent.set(node.parentKey, children);
      }
      children.push(node);
    }
  }
  for (const children of childrenByParent.values()) {
    children.sort(compareBlockOrderNodes);
  }

  const roots: BlockOrderNode[] = [];
  for (const node of nodes) {
    if (node.parentKey === null) {
      roots.push(node);
    }
  }
  roots.sort(compareBlockOrderNodes);

  const visited = new Set<string>();
  const ordered: BlockOrderNode[] = [];

  for (const root of roots) {
    if (visited.has(root.key)) {
      continue;
    }
    visited.add(root.key);
    ordered.push(root);
    const stack: Array<{ node: BlockOrderNode; childIndex: number }> = [
      { node: root, childIndex: 0 },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame === undefined) {
        break;
      }
      const children = childrenByParent.get(frame.node.key) ?? [];
      if (frame.childIndex < children.length) {
        const child = children[frame.childIndex];
        frame.childIndex += 1;
        if (child === undefined) {
          continue;
        }
        if (visited.has(child.key)) {
          continue;
        }
        visited.add(child.key);
        ordered.push(child);
        stack.push({ node: child, childIndex: 0 });
      } else {
        stack.pop();
      }
    }
  }

  const unvisited: BlockOrderNode[] = [];
  for (const node of nodes) {
    if (!visited.has(node.key)) {
      unvisited.push(node);
    }
  }
  unvisited.sort(compareBlockOrderNodes);

  const invalid: InvalidBlockOrderItem[] = [];
  const reasonByKey = new Map<string, 'missing-parent' | 'cycle'>();
  for (const node of unvisited) {
    let reason = reasonByKey.get(node.key);
    if (reason === undefined) {
      const path: string[] = [];
      const indexByKey = new Map<string, number>();
      let current: string | null = node.parentKey;
      let resolved: 'missing-parent' | 'cycle' | null = null;
      while (current !== null) {
        const knownReason = reasonByKey.get(current);
        if (knownReason !== undefined) {
          resolved = knownReason;
          break;
        }
        if (indexByKey.has(current)) {
          resolved = 'cycle';
          break;
        }
        indexByKey.set(current, path.length);
        path.push(current);
        const parentNode = byKey.get(current);
        if (parentNode === undefined) {
          resolved = 'missing-parent';
          break;
        }
        current = parentNode.parentKey;
      }
      reason = resolved ?? 'missing-parent';
      for (const key of path) {
        reasonByKey.set(key, reason);
      }
      reasonByKey.set(node.key, reason);
    }
    invalid.push({ node, reason });
  }

  return { ordered, invalid };
}
