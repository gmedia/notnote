import type { BlockType } from '@notnote/shared';

export const NOTION_BLOCK_TYPES = [
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'heading_4',
  'bulleted_list_item',
  'numbered_list_item',
  'to_do',
  'toggle',
  'quote',
  'callout',
  'code',
  'equation',
  'divider',
  'image',
  'video',
  'audio',
  'file',
  'pdf',
  'bookmark',
  'embed',
  'link_preview',
  'table',
  'table_row',
  'column_list',
  'column',
  'child_page',
  'child_database',
  'synced_block',
  'template',
  'table_of_contents',
  'breadcrumb',
  'tab',
  'link_to_page',
  'meeting_notes',
  'transcription',
  'unsupported',
] as const;

export type NotionBlockType = (typeof NOTION_BLOCK_TYPES)[number];

export const NOTION_BLOCK_MAP: Readonly<Record<NotionBlockType, BlockType>> = {
  paragraph: 'paragraph',
  heading_1: 'heading1',
  heading_2: 'heading2',
  heading_3: 'heading3',
  heading_4: 'heading4',
  bulleted_list_item: 'bulleted_list_item',
  numbered_list_item: 'numbered_list_item',
  to_do: 'task',
  toggle: 'toggle',
  quote: 'quote',
  callout: 'callout',
  code: 'code',
  equation: 'equation',
  divider: 'divider',
  image: 'image',
  video: 'video',
  audio: 'audio',
  file: 'file',
  pdf: 'pdf',
  bookmark: 'bookmark',
  embed: 'embed',
  link_preview: 'link_preview',
  table: 'table',
  table_row: 'table_row',
  column_list: 'columns',
  column: 'column',
  child_page: 'child_page',
  child_database: 'child_database',
  synced_block: 'synced_block',
  template: 'template',
  table_of_contents: 'table_of_contents',
  breadcrumb: 'breadcrumb',
  tab: 'tab',
  link_to_page: 'link_to_page',
  meeting_notes: 'meeting_notes',
  transcription: 'meeting_notes',
  unsupported: 'unsupported',
};

/** Types where losing the native form is acceptable only if reported. */
export const CRITICAL_NOTION_BLOCKS: ReadonlySet<NotionBlockType> = new Set([
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'bulleted_list_item',
  'numbered_list_item',
  'table',
  'image',
  'code',
]);

export interface FidelityTargets {
  readonly pageCoverage: number;
  readonly nativeBlockCoverage: number;
  readonly placeholderRate: number;
  readonly linkResolution: number;
  readonly relationIntegrity: number;
  readonly fileRetrieval: number;
}

export const DEFAULT_FIDELITY_TARGETS: FidelityTargets = {
  pageCoverage: 1,
  nativeBlockCoverage: 0.95,
  placeholderRate: 0.05,
  linkResolution: 0.98,
  relationIntegrity: 0.98,
  fileRetrieval: 0.995,
};

export function isNativeMapping(type: NotionBlockType): boolean {
  return NOTION_BLOCK_MAP[type] !== 'unsupported';
}

export function placeholderRate(blocksTotal: number, placeholders: number): number {
  if (blocksTotal === 0) {
    return 0;
  }
  return placeholders / blocksTotal;
}

export { createNotionClient, DEFAULT_MAX_PAGES, NotionHttpError } from './client.js';
export type {
  NotionBlock,
  NotionClient,
  NotionClientOptions,
  NotionDatabase,
  NotionListOptions,
  NotionObject,
  NotionPage,
  NotionQueryBody,
  NotionUser,
} from './client.js';
export { isSafeRichTextHref, mapNotionRichText, mapSingleRichText } from './rich-text.js';
export type { NotionRichTextAnnotationsInput, NotionRichTextInput } from './rich-text.js';
export { buildFidelityReport, evaluateFidelityTargets } from './fidelity-report.js';
export type { FidelityEvaluation, FidelityReportInput } from './fidelity-report.js';
export { resolvePageLinks, resolveRelationEdges } from './reference-resolution.js';
export type {
  PageLinkInput,
  PageLinkResolution,
  RelationResolution,
  RelationTripleInput,
  ResolvedPageLink,
  ResolvedRelationEdge,
} from './reference-resolution.js';
export { canonicalJson, diffManifests, hashCanonical, hashManifestItem } from './delta-manifest.js';
export type { DeltaSyncPlan, ManifestHashEntry, ManifestSourceItem } from './delta-manifest.js';
export { PHONE_MIN_DIGITS, normalizeNotionPropertyValue } from './property-values.js';
export type { NotionPropertyInput, PropertyNormalizeResult } from './property-values.js';
export { assessAssetUrl, assessAssetUrls, parseAmzDateToIsoMs } from './asset-url-expiry.js';
export type { AssetUrlAssessment } from './asset-url-expiry.js';
export { planBlockInsertionOrder } from './block-order.js';
export type { BlockInsertionPlan, BlockOrderNode, InvalidBlockOrderItem } from './block-order.js';
export { buildFileLedger, checksumFile } from './file-ledger.js';
export type { ExpectedFile, FileChecksum, FileLedger, RetrievedFile } from './file-ledger.js';
export { planImportResume } from './checkpoint-plan.js';
export type {
  ImportCheckpoint,
  ImportPass,
  ImportResumePlan,
  ImportStep,
  PendingImportStep,
  PendingReason,
} from './checkpoint-plan.js';
export { NOTION_COLUMN_TYPE_MAP, planDatabaseSchema } from './database-schema.js';
export type {
  DatabaseColumnType,
  DatabaseSchemaPlan,
  NotionColumnType,
  PlannedDatabaseColumn,
  PlannedFormulaColumn,
  SkippedDatabaseProperty,
  SkippedFormulaProperty,
  SkippedPropertyReason,
} from './database-schema.js';
export { NOTION_FORMULA_FUNCTIONS, translateNotionFormula } from './formula-translation.js';
export type {
  FormulaReason,
  FormulaTranslation,
  NotionFormulaProperty,
  NotionFunctionRule,
} from './formula-translation.js';
export { mapPageProperties } from './page-properties.js';
export type {
  InvalidPageProperty,
  LossyPageProperty,
  PagePropertyLoss,
  PagePropertyMapping,
  PagePropertyValue,
} from './page-properties.js';
export { MAX_PAGE_COVER_LENGTH, MAX_PAGE_ICON_BYTES, readPageLook } from './page-look.js';
export type { PageLook, PageLookLoss } from './page-look.js';
export { fetchBlockTree } from './block-tree.js';
export type {
  BlockTree,
  BlockTreeNode,
  BlockTreeSkipReason,
  FetchBlockTreeOptions,
  SkippedBlockChildren,
} from './block-tree.js';
export { mapNotionBlocks } from './block-mapping.js';
export type {
  BlockLinkTotals,
  BlockLoss,
  BlockMapping,
  BlockPlaceholder,
  LossyBlock,
  MappedBlock,
  MappedBlockProps,
  NotionHostedFile,
} from './block-mapping.js';
export { blocksToEditorDocument } from './editor-document.js';
export type {
  EditorBlockquote,
  EditorBookmark,
  EditorCallout,
  EditorChildPage,
  EditorCodeBlock,
  EditorColumn,
  EditorColumns,
  EditorDocument,
  EditorDocumentResult,
  EditorEquation,
  EditorFile,
  EditorHeading,
  EditorImage,
  EditorInline,
  EditorList,
  EditorListItem,
  EditorMark,
  EditorMention,
  EditorNode,
  EditorParagraph,
  EditorSyncedBlock,
  EditorTable,
  EditorTableCell,
  EditorTableRow,
  EditorTaskItem,
  EditorTaskList,
  EditorText,
  EditorToggle,
  SimplifiedBlock,
  SimplifiedReason,
} from './editor-document.js';
export { planInventory, resolveBlockParents } from './inventory.js';
export type {
  BlockParentLookup,
  Inventory,
  InventoryBlockParent,
  InventoryEntry,
  InventoryProblem,
  InventoryProblemReason,
} from './inventory.js';
export { exportReferenceId, planMarkdownExport } from './markdown-export.js';
export type {
  MarkdownExportAsset,
  MarkdownExportContents,
  MarkdownExportDatabase,
  MarkdownExportFile,
  MarkdownExportLoss,
  MarkdownExportLossReason,
  MarkdownExportOptions,
  MarkdownExportPage,
  MarkdownExportPlan,
  MarkdownExportRow,
} from './markdown-export.js';
export { importMarkdownExport } from './markdown-export-import.js';
export type {
  MarkdownExportImportFailure,
  MarkdownExportImportLoss,
  MarkdownExportImportOptions,
  MarkdownExportImportResult,
} from './markdown-export-import.js';
export { IMPORT_ISSUE_STEPS, runImport } from './run-import.js';
export type {
  CreatedImportObject,
  CreatedRow,
  ImportCheckpointStore,
  ImportIssue,
  ImportIssueKind,
  ImportIssueStep,
  ImportLook,
  ImportProgress,
  ImportRecord,
  ImportResult,
  ImportRowValues,
  ImportSource,
  ImportTarget,
  PageContentsSummary,
  RunImportOptions,
} from './run-import.js';
