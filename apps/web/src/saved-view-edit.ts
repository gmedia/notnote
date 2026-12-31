import { ApiClientError } from './api.js';
import type { DatabaseClient, DatabaseViewConfigDto, DatabaseViewDto } from './database-client.js';
import { controlsToViewConfig } from './saved-view-model.js';
import type { ViewControls } from './saved-view-model.js';

export type UpdateViewClient = Pick<DatabaseClient, 'listViews' | 'updateView'>;

export interface ViewUpdateResult {
  readonly views: readonly DatabaseViewDto[];
  readonly error: string | null;
}

export interface ViewReplacement {
  /** The active lines; without them the single filter and sort are stored. */
  readonly lines?: DatabaseViewConfigDto | null;
  /** Says why the stored config must be kept, or null when it may be replaced. */
  readonly refusal?: (stored: DatabaseViewConfigDto) => string | null;
}

/** Says why the filter and sort of the table must not replace the config, or null when they may. */
export function viewUpdateRefusal(config: DatabaseViewConfigDto): string | null {
  for (const key of ['filters', 'sorts'] as const) {
    const count = config[key].length;
    if (count > 1) {
      return `This view cannot be updated: it has ${count} ${key}, but the single filter and sort hold only one. Use Apply view to change all of them`;
    }
  }
  return null;
}

/** Keeps the order of the API: an update never moves a view, and the API puts a new view last. */
export function putView(
  views: readonly DatabaseViewDto[],
  view: DatabaseViewDto,
): readonly DatabaseViewDto[] {
  if (!views.some((other) => other.id === view.id)) return [...views, view];
  return views.map((other) => (other.id === view.id ? view : other));
}

export function isViewNotFound(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 404 && error.code === 'view_not_found';
}

function viewGone(): ApiClientError {
  return new ApiClientError(
    'View not found: it was deleted. The filter and sort of the table are kept; use Save view to store them in a new view',
    404,
    'view_not_found',
  );
}

type ViewLayoutOption = { readonly layout?: DatabaseViewConfigDto['layout'] };

/** Reads the view again first, so a newer name or a second filter of another user is not lost. */
export async function updateStoredView(
  client: UpdateViewClient,
  dataSourceId: string,
  viewId: string,
  controls: ViewControls,
  { lines = null, refusal, layout }: ViewReplacement & ViewLayoutOption = {},
): Promise<ViewUpdateResult> {
  const views = await client.listViews(dataSourceId);
  const stored = views.find((view) => view.id === viewId);
  if (stored === undefined) throw viewGone();
  const tooMany = lines === null ? viewUpdateRefusal(stored.config) : null;
  const error = tooMany ?? refusal?.(stored.config) ?? null;
  if (error !== null) return { views, error };
  const updated = await client
    .updateView(dataSourceId, viewId, {
      name: stored.name,
      config: {
        ...(lines ?? controlsToViewConfig(controls)),
        ...(layout === undefined ? {} : { layout }),
      },
    })
    .catch((err: unknown) => {
      throw isViewNotFound(err) ? viewGone() : err;
    });
  return { views: putView(views, updated), error: null };
}
