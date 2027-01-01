import { formatRequestError } from './api.js';
import type { DatabaseClient } from './database-client.js';
import { ROW_PAGE_NOT_OPENED, openRowAsFullPage } from './open-row-model.js';
import type { RowHost } from './open-row-model.js';

export type RelatedRowOutcome =
  | { readonly status: 'opened' }
  | { readonly status: 'failed'; readonly message: string }
  | { readonly status: 'superseded' };

export interface OpenRelatedRowArgs {
  readonly client: Pick<DatabaseClient, 'getRow'>;
  readonly host: RowHost | undefined;
  readonly targetDataSourceId: string;
  readonly rowId: string;
  readonly isWanted: () => boolean;
}

/** Opens a linked row as a full page after loading its page ID. Late answers are dropped. */
export async function openRelatedRow(args: OpenRelatedRowArgs): Promise<RelatedRowOutcome> {
  const { client, host, targetDataSourceId, rowId, isWanted } = args;
  if (host === undefined) {
    return { status: 'failed', message: ROW_PAGE_NOT_OPENED };
  }
  try {
    const row = await client.getRow(targetDataSourceId, rowId);
    if (!isWanted()) return { status: 'superseded' };
    let opened = false;
    let failure: string | null = null;
    await openRowAsFullPage({
      host,
      located: { dataSourceId: targetDataSourceId, row },
      isWanted,
      onOpened: () => {
        opened = true;
      },
      onNotOpened: (message) => {
        failure = message;
      },
    });
    if (!isWanted()) return { status: 'superseded' };
    if (opened) return { status: 'opened' };
    return { status: 'failed', message: failure ?? ROW_PAGE_NOT_OPENED };
  } catch (error) {
    if (!isWanted()) return { status: 'superseded' };
    return { status: 'failed', message: formatRequestError(error) };
  }
}
