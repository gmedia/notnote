import {
  DEFAULT_FIDELITY_TARGETS,
  isNativeMapping,
  placeholderRate,
  type NotionBlockType,
} from '@notnote/notion-import';
import { openHtmlExport, scanExport, type FileTotals } from './inspect.js';
import { findFidelityBlockTypes } from './links.js';
import { countRelationLinks, findRelations, type RelationTotals } from './relations.js';

export interface FidelityBlocks {
  readonly total: number;
  readonly native: number;
  readonly placeholders: number;
  readonly nativeCoverage: number;
  readonly placeholderRate: number;
}

export interface FidelityLinks {
  readonly local: number;
  readonly resolved: number;
  readonly missing: number;
  readonly expiring: number;
  readonly outside: number;
}

export interface UnsupportedBlocks {
  readonly type: NotionBlockType;
  readonly blocks: number;
}

export interface ExportFidelity {
  readonly pages: number;
  readonly blocks: FidelityBlocks;
  readonly links: FidelityLinks;
  readonly relations: RelationTotals;
  readonly files: FileTotals;
  readonly unsupported: readonly string[];
  readonly unsupportedBlocks: readonly UnsupportedBlocks[];
}

export interface FidelityTargetCheck {
  readonly actual: number;
  readonly target: number;
  readonly passed: boolean;
}

export interface FidelityCheck {
  readonly nativeBlockCoverage: FidelityTargetCheck;
  readonly placeholderRate: FidelityTargetCheck;
  readonly linkResolution: FidelityTargetCheck;
  readonly relationIntegrity: FidelityTargetCheck;
  readonly fileRetrieval: FidelityTargetCheck;
}

export function readFidelity(path: string): ExportFidelity {
  const htmlExport = openHtmlExport(path);
  const relations = countRelationLinks(findRelations(htmlExport.counted).relations);
  let native = 0;
  let placeholders = 0;
  const placeholderCounts = new Map<NotionBlockType, number>();

  const { inspection, files } = scanExport(htmlExport, (_page, html) => {
    for (const type of findFidelityBlockTypes(html)) {
      if (isNativeMapping(type)) {
        native += 1;
      } else {
        placeholders += 1;
        placeholderCounts.set(type, (placeholderCounts.get(type) ?? 0) + 1);
      }
    }
  });

  const total = native + placeholders;
  const { localLinks, missing, expiring, outside } = inspection;
  const unsupported = [...placeholderCounts.keys()].sort();
  return {
    pages: inspection.pages,
    blocks: {
      total,
      native,
      placeholders,
      nativeCoverage: total === 0 ? 0 : native / total,
      placeholderRate: placeholderRate(total, placeholders),
    },
    links: {
      local: localLinks,
      resolved: localLinks - missing.length,
      missing: missing.length,
      expiring: expiring.length,
      outside: outside.length,
    },
    relations,
    files,
    unsupported,
    unsupportedBlocks: unsupported.map((type) => ({
      type,
      blocks: placeholderCounts.get(type) ?? 0,
    })),
  };
}

export function checkFidelity(fidelity: ExportFidelity): FidelityCheck {
  const { local, resolved } = fidelity.links;
  const linkResolution = local === 0 ? 1 : resolved / local;
  const { relations, files } = fidelity;
  const relationIntegrity = relations.total === 0 ? 1 : relations.resolved / relations.total;
  const fileRetrieval = files.total === 0 ? 1 : files.retrieved / files.total;
  const targets = DEFAULT_FIDELITY_TARGETS;
  return {
    nativeBlockCoverage: {
      actual: fidelity.blocks.nativeCoverage,
      target: targets.nativeBlockCoverage,
      passed: fidelity.blocks.nativeCoverage >= targets.nativeBlockCoverage,
    },
    placeholderRate: {
      actual: fidelity.blocks.placeholderRate,
      target: targets.placeholderRate,
      passed: fidelity.blocks.placeholderRate <= targets.placeholderRate,
    },
    linkResolution: {
      actual: linkResolution,
      target: targets.linkResolution,
      passed: linkResolution >= targets.linkResolution,
    },
    relationIntegrity: {
      actual: relationIntegrity,
      target: targets.relationIntegrity,
      passed: relationIntegrity >= targets.relationIntegrity,
    },
    fileRetrieval: {
      actual: fileRetrieval,
      target: targets.fileRetrieval,
      passed: fileRetrieval >= targets.fileRetrieval,
    },
  };
}
