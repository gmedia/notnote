import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { ImportFidelityReport } from '@notnote/shared';
import type { Pool } from 'pg';
import { isPlainObject } from './database-rows.js';
import { isUuid } from './repository.js';

export interface SyntheticBlock {
  readonly type: string;
  readonly text?: string;
  readonly linkToPage?: string;
}

export interface SyntheticPage {
  readonly key: string;
  readonly title: string;
  readonly blocks: readonly SyntheticBlock[];
  readonly relatedPageKeys?: readonly string[];
}

export interface SyntheticPlannedBlock {
  readonly position: number;
  readonly type: string;
  readonly native: boolean;
  readonly content: {
    readonly text: string;
    readonly sourceType: string;
  };
}

export interface SyntheticPlannedPage {
  readonly key: string;
  readonly title: string;
  readonly blocks: readonly SyntheticPlannedBlock[];
}

export interface SyntheticImportPlan {
  readonly pages: readonly SyntheticPlannedPage[];
  readonly pagesTotal: number;
  readonly blocksTotal: number;
  readonly blocksNative: number;
  readonly blocksPlaceholder: number;
  readonly linksTotal: number;
  readonly linksResolved: number;
  readonly relationsTotal: number;
  readonly relationsValid: number;
  readonly unsupported: readonly string[];
}

export interface ImportMetricsInput {
  readonly pagesTotal: number;
  readonly pagesImported: number;
  readonly blocksTotal: number;
  readonly blocksNative: number;
  readonly blocksPlaceholder: number;
  readonly linksTotal: number;
  readonly linksResolved: number;
  readonly relationsTotal: number;
  readonly relationsValid: number;
}

export interface SyntheticImportMetrics {
  readonly pageCoverage: number;
  readonly nativeBlockCoverage: number;
  readonly placeholderRate: number;
  readonly linkResolution: number;
  readonly relationIntegrity: number;
}

export interface SyntheticImportResponse {
  readonly pageIds: string[];
  readonly report: ImportFidelityReport;
  readonly metrics: SyntheticImportMetrics;
  readonly unmigratable: readonly string[];
}

export interface SyntheticImportService {
  importSynthetic(
    userId: string,
    workspaceId: string,
    fixtureId: string,
  ): Promise<SyntheticImportResponse>;
}

export interface PostgresSyntheticImportOptions {
  readonly pool: Pool;
}

export interface InMemorySyntheticImportOptions {
  readonly createPage: (
    userId: string,
    ws: string,
    title: string,
  ) => Promise<{ readonly id: string }>;
  readonly checkWorkspaceAccess?: (userId: string, ws: string) => Promise<void>;
}

export const UNMIGRATABLE_DISCLOSURE = [
  'page history',
  'permissions',
  'backlinks',
  'notifications',
] as const;

const FIXTURE_ID = 'phase1-sample';
const BLOCK_TYPE_PATTERN = /^[a-z0-9_]{1,64}$/;
const NUL = String.fromCharCode(0);
const NATIVE_MAP = new Map<string, string>([
  ['paragraph', 'paragraph'],
  ['heading_1', 'heading1'],
  ['heading_2', 'heading2'],
  ['heading_3', 'heading3'],
  ['bulleted_list_item', 'bulleted_list_item'],
  ['numbered_list_item', 'numbered_list_item'],
  ['quote', 'quote'],
  ['code', 'code'],
  ['divider', 'divider'],
]);

const MEMBERSHIP_SQL = 'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
const INSERT_PAGE_SQL =
  "INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'page') RETURNING id";
const INSERT_BLOCK_SQL =
  'INSERT INTO blocks (workspace_id, page_id, type, position, content) VALUES ($1, $2, $3, $4, $5::jsonb)';

function invalid(message: string): never {
  throw new NotNoteError('invalid_body', message);
}

export function phase1SamplePages(): SyntheticPage[] {
  return [
    {
      key: 'page-1',
      title: 'Synthetic launch plan',
      blocks: [
        { type: 'paragraph', text: 'Welcome to the imported plan.', linkToPage: 'page-1' },
        { type: 'heading_1', text: 'Goals' },
        { type: 'heading_2', text: 'Milestones' },
        { type: 'bulleted_list_item', text: 'Ship MVP' },
        { type: 'bulleted_list_item', text: 'Write docs' },
        { type: 'numbered_list_item', text: 'Step one' },
        { type: 'quote', text: 'Keep it simple' },
        { type: 'code', text: 'console.log(1)' },
        { type: 'to_do', text: 'Task item' },
        { type: 'callout', text: 'Callout item' },
      ],
    },
  ];
}

export function buildSyntheticImportPlan(pages: readonly SyntheticPage[]): SyntheticImportPlan {
  if (!Array.isArray(pages) || pages.length > 20) {
    invalid('pages must be an array with at most 20 pages');
  }
  const pageKeys = new Set<string>();
  const mappedPages: SyntheticPlannedPage[] = [];
  const linkTargets: string[] = [];
  const relatedTargets: string[] = [];
  const unmapped = new Set<string>();
  let blocksTotal = 0;
  let blocksNative = 0;

  for (const rawPage of pages as readonly unknown[]) {
    if (!isPlainObject(rawPage)) {
      invalid('Each page must be a plain object');
    }
    const key = rawPage['key'];
    if (typeof key !== 'string' || key.trim().length < 1 || key.trim().length > 100) {
      invalid('Page key must be a string with trim length 1..100');
    }
    if (pageKeys.has(key)) {
      invalid('Page keys must be unique');
    }
    pageKeys.add(key);

    const title = rawPage['title'];
    if (
      typeof title !== 'string' ||
      title.length < 1 ||
      title.length > 500 ||
      title.includes(NUL)
    ) {
      invalid('Page title must be a string of length 1..500');
    }

    const rawBlocks: unknown = rawPage['blocks'];
    if (!Array.isArray(rawBlocks) || rawBlocks.length > 200) {
      invalid('Page blocks must be an array with at most 200 blocks');
    }

    if (Object.hasOwn(rawPage, 'relatedPageKeys')) {
      const related: unknown = rawPage['relatedPageKeys'];
      if (!Array.isArray(related) || related.length > 50) {
        invalid('relatedPageKeys must be an array with at most 50 entries');
      }
      for (let index = 0; index < related.length; index += 1) {
        const target: unknown = related[index];
        if (typeof target !== 'string' || target.length > 100) {
          invalid('relatedPageKeys entries must be strings of at most 100 characters');
        }
        relatedTargets.push(target);
      }
    }

    const blocks: SyntheticPlannedBlock[] = [];
    for (let position = 0; position < rawBlocks.length; position += 1) {
      const rawBlock: unknown = rawBlocks[position];
      if (!isPlainObject(rawBlock)) {
        invalid('Each block must be a plain object');
      }
      const type = rawBlock['type'];
      if (typeof type !== 'string' || !BLOCK_TYPE_PATTERN.test(type)) {
        invalid('Block type must match /^[a-z0-9_]{1,64}$/');
      }
      const text: unknown = Object.hasOwn(rawBlock, 'text') ? rawBlock['text'] : '';
      if (typeof text !== 'string' || text.length > 20_000 || text.includes(NUL)) {
        invalid('Block text must be a string of at most 20000 characters');
      }
      if (Object.hasOwn(rawBlock, 'linkToPage')) {
        const link: unknown = rawBlock['linkToPage'];
        if (typeof link !== 'string' || link.length > 100) {
          invalid('linkToPage must be a string of at most 100 characters');
        }
        linkTargets.push(link);
      }
      const nativeType = NATIVE_MAP.get(type);
      const native = nativeType !== undefined;
      if (native) {
        blocksNative += 1;
      } else {
        unmapped.add(type);
      }
      blocks.push({
        position,
        type: nativeType ?? 'unsupported',
        native,
        content: { text, sourceType: type },
      });
    }

    blocksTotal += blocks.length;
    mappedPages.push({ key, title, blocks });
  }

  const blocksPlaceholder = blocksTotal - blocksNative;
  return {
    pages: mappedPages,
    pagesTotal: pages.length,
    blocksTotal,
    blocksNative,
    blocksPlaceholder,
    linksTotal: linkTargets.length,
    linksResolved: linkTargets.filter((target) => pageKeys.has(target)).length,
    relationsTotal: relatedTargets.length,
    relationsValid: relatedTargets.filter((target) => pageKeys.has(target)).length,
    unsupported: Array.from(unmapped).sort(),
  };
}

export function buildImportMetrics(input: ImportMetricsInput): SyntheticImportMetrics {
  return {
    pageCoverage: input.pagesTotal === 0 ? 1 : input.pagesImported / input.pagesTotal,
    nativeBlockCoverage: input.blocksTotal === 0 ? 0 : input.blocksNative / input.blocksTotal,
    placeholderRate: input.blocksTotal === 0 ? 0 : input.blocksPlaceholder / input.blocksTotal,
    linkResolution: input.linksTotal === 0 ? 1 : input.linksResolved / input.linksTotal,
    relationIntegrity: input.relationsTotal === 0 ? 1 : input.relationsValid / input.relationsTotal,
  };
}

function buildImportResponse(
  plan: SyntheticImportPlan,
  pageIds: string[],
): SyntheticImportResponse {
  const pagesImported = pageIds.length;
  return {
    pageIds,
    report: {
      pagesTotal: plan.pagesTotal,
      pagesImported,
      blocksTotal: plan.blocksTotal,
      blocksNative: plan.blocksNative,
      blocksPlaceholder: plan.blocksPlaceholder,
      linksTotal: plan.linksTotal,
      linksResolved: plan.linksResolved,
      relationsTotal: plan.relationsTotal,
      relationsValid: plan.relationsValid,
      unsupported: [...plan.unsupported],
      generatedAt: new Date().toISOString(),
    },
    metrics: buildImportMetrics({
      pagesTotal: plan.pagesTotal,
      pagesImported,
      blocksTotal: plan.blocksTotal,
      blocksNative: plan.blocksNative,
      blocksPlaceholder: plan.blocksPlaceholder,
      linksTotal: plan.linksTotal,
      linksResolved: plan.linksResolved,
      relationsTotal: plan.relationsTotal,
      relationsValid: plan.relationsValid,
    }),
    unmigratable: Array.from(UNMIGRATABLE_DISCLOSURE),
  };
}

export function createPostgresSyntheticImportService(
  options: PostgresSyntheticImportOptions,
): SyntheticImportService {
  const { pool } = options;
  return {
    async importSynthetic(userId, workspaceId, fixtureId) {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(userId)) {
        throw new NotNoteError('invalid_body', 'userId must be a valid UUID');
      }
      if (fixtureId !== FIXTURE_ID) {
        throw new NotNoteError('invalid_body', "fixtureId must be 'phase1-sample'");
      }
      const ws = workspaceId.toLowerCase();
      const uid = userId.toLowerCase();
      const plan = buildSyntheticImportPlan(phase1SamplePages());
      return withWorkspaceTransaction(pool, ws, async (client) => {
        const membership = await client.query(MEMBERSHIP_SQL, [ws, uid]);
        if (membership.rows.length === 0) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const pageIds: string[] = [];
        for (const page of plan.pages) {
          const inserted = await client.query<{ id: string }>(INSERT_PAGE_SQL, [ws, page.title]);
          const id = inserted.rows[0]?.id;
          if (typeof id !== 'string') {
            throw new Error('Expected RETURNING id row');
          }
          pageIds.push(id.toLowerCase());
        }
        for (const [index, page] of plan.pages.entries()) {
          const pageId = pageIds[index];
          if (pageId === undefined) {
            throw new Error('Missing inserted page id');
          }
          for (const block of page.blocks) {
            await client.query(INSERT_BLOCK_SQL, [
              ws,
              pageId,
              block.type,
              block.position,
              JSON.stringify(block.content),
            ]);
          }
        }
        return buildImportResponse(plan, pageIds);
      });
    },
  };
}

export function createInMemorySyntheticImportService(
  options: InMemorySyntheticImportOptions,
): SyntheticImportService {
  const blocksByPageId = new Map<string, SyntheticPlannedBlock[]>();
  return {
    async importSynthetic(userId, workspaceId, fixtureId) {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (fixtureId !== FIXTURE_ID) {
        throw new NotNoteError('invalid_body', "fixtureId must be 'phase1-sample'");
      }
      const ws = workspaceId.toLowerCase();
      const plan = buildSyntheticImportPlan(phase1SamplePages());
      if (options.checkWorkspaceAccess !== undefined) {
        await options.checkWorkspaceAccess(userId, ws);
      }
      const pageIds: string[] = [];
      for (const page of plan.pages) {
        const created = await options.createPage(userId, ws, page.title);
        const pageId = String(created.id).toLowerCase();
        pageIds.push(pageId);
        blocksByPageId.set(
          pageId,
          page.blocks.map((block) => ({ ...block, content: { ...block.content } })),
        );
      }
      return buildImportResponse(plan, pageIds);
    },
  };
}
