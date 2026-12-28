import { NotNoteError } from '@notnote/shared';

export interface PageLinkInput {
  readonly fromPageKey: string;
  readonly toPageKey: string;
}

export interface ResolvedPageLink {
  readonly fromPageId: string;
  readonly toPageId: string;
}

export interface PageLinkResolution {
  readonly resolved: readonly ResolvedPageLink[];
  readonly linksTotal: number;
  readonly linksResolved: number;
  readonly unresolved: readonly PageLinkInput[];
}

export interface RelationTripleInput {
  readonly propertyKey: string;
  readonly sourceRowKey: string;
  readonly targetRowKey: string;
}

export interface ResolvedRelationEdge {
  readonly propertyId: string;
  readonly sourceRowId: string;
  readonly targetRowId: string;
}

export interface RelationResolution {
  readonly edges: readonly ResolvedRelationEdge[];
  readonly relationsTotal: number;
  readonly relationsValid: number;
  readonly unresolved: readonly RelationTripleInput[];
}

/**
 * Looks up a non-blank source key and returns a non-blank mapped ID verbatim (never trimmed).
 * Empty or whitespace-only keys return `null` even if the map holds an entry for them; mapped
 * values that are non-strings or whitespace-only return `null`.
 */
function lookupNonBlank(map: ReadonlyMap<string, string>, key: string): string | null {
  if (typeof key !== 'string' || key.trim() === '') {
    return null;
  }
  const val = map.get(key);
  return typeof val === 'string' && val.trim() !== '' ? val : null;
}

function assertReadonlyMap(value: ReadonlyMap<string, string>, field: string): void {
  if (!value || typeof value.get !== 'function') {
    throw new NotNoteError('invalid_reference_lookup_map', `${field} must be a ReadonlyMap`);
  }
}

/**
 * Pass-3 page link resolution (product-spec §4.6, ADR-007).
 *
 * `linksTotal` counts every link occurrence in input (`links.length`); repeated links are real
 * occurrences and are never deduplicated. An entry resolves only when both its source and target
 * keys are non-blank and map to non-blank IDs, which are kept verbatim. Each resolved occurrence
 * produces a fresh `ResolvedPageLink`, so `resolved.length === linksResolved`. Unresolved entries
 * produce fresh shallow copies of the original key pair with no guessed targets, guaranteeing
 * `linksResolved + unresolved.length === linksTotal`. Zero side effects, never mutates inputs.
 */
export function resolvePageLinks(
  links: readonly PageLinkInput[],
  pageIdByKey: ReadonlyMap<string, string>,
): PageLinkResolution {
  assertReadonlyMap(pageIdByKey, 'pageIdByKey');
  const resolved: ResolvedPageLink[] = [];
  const unresolved: PageLinkInput[] = [];

  for (const link of links) {
    const fromPageId = lookupNonBlank(pageIdByKey, link.fromPageKey);
    const toPageId = lookupNonBlank(pageIdByKey, link.toPageKey);
    if (fromPageId !== null && toPageId !== null) {
      resolved.push({ fromPageId, toPageId });
    } else {
      unresolved.push({ fromPageKey: link.fromPageKey, toPageKey: link.toPageKey });
    }
  }

  return {
    resolved,
    linksTotal: links.length,
    linksResolved: resolved.length,
    unresolved,
  };
}

/**
 * Pass-3 relation edge resolution (product-spec §4.6, ADR-007).
 *
 * Self-relations (`sourceRowId === targetRowId`) ARE allowed: schema foreign keys do not forbid
 * them, and only duplicate `(workspace_id, property_id, source_row_id, target_row_id)` tuples are
 * constrained by `relations_edge_uq`.
 *
 * `relationsValid` counts source relation references whose property, source row, and target row
 * all resolved to non-blank mapped IDs, so `relationsValid + unresolved.length === relationsTotal`
 * and `relationIntegrity = relationsTotal === 0 ? 1 : relationsValid / relationsTotal` reflects
 * source reference fidelity rather than deduplicated DB row count. `edges` holds unique
 * `(propertyId, sourceRowId, targetRowId)` triples deduplicated only when the AC-mandated key
 * `${propertyId}\u001f${sourceRowId}\u001f${targetRowId}` has not been seen in the local `seen`
 * set (with the AC-mandated caveat that IDs themselves containing U+001F can share that exact
 * key string), appended in first-seen input order and guaranteeing `edges.length <= relationsValid`.
 * Unresolved triples are never given guessed or fallback targets, never counted in `relationsValid`,
 * and never touch `edges` or the dedupe set.
 */
export function resolveRelationEdges(input: {
  readonly relations: readonly RelationTripleInput[];
  readonly propertyIdByKey: ReadonlyMap<string, string>;
  readonly rowIdByKey: ReadonlyMap<string, string>;
}): RelationResolution {
  assertReadonlyMap(input.propertyIdByKey, 'propertyIdByKey');
  assertReadonlyMap(input.rowIdByKey, 'rowIdByKey');

  const edges: ResolvedRelationEdge[] = [];
  const unresolved: RelationTripleInput[] = [];
  const seen = new Set<string>();
  let relationsValid = 0;

  for (const triple of input.relations) {
    const propertyId = lookupNonBlank(input.propertyIdByKey, triple.propertyKey);
    const sourceRowId = lookupNonBlank(input.rowIdByKey, triple.sourceRowKey);
    const targetRowId = lookupNonBlank(input.rowIdByKey, triple.targetRowKey);

    if (propertyId !== null && sourceRowId !== null && targetRowId !== null) {
      relationsValid += 1;
      const dedupeKey = `${propertyId}\u001f${sourceRowId}\u001f${targetRowId}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        edges.push({ propertyId, sourceRowId, targetRowId });
      }
    } else {
      unresolved.push({
        propertyKey: triple.propertyKey,
        sourceRowKey: triple.sourceRowKey,
        targetRowKey: triple.targetRowKey,
      });
    }
  }

  return {
    edges,
    relationsTotal: input.relations.length,
    relationsValid,
    unresolved,
  };
}
