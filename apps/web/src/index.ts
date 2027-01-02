export const WEB_APP_NAME = 'NotNote Web';

export const WEB_ROUTES = [
  '/',
  '/login',
  '/workspace/:workspaceId',
  '/page/:pageId',
  '/database/:databaseId',
  '/settings',
] as const;

export type WebRoute = (typeof WEB_ROUTES)[number];

export {
  ApiClientError,
  createHttpApiClient,
  formatRequestError,
  isValidStubSubject,
} from './api.js';
export type { ApiClientIssue, HttpApiClientOptions, WorkspacePageApi } from './api.js';
export {
  collectDescendantIds,
  flattenVisiblePages,
  isTreeNavigationKey,
  moveTargetPages,
  pageDisplayTitle,
  reduceTreeKey,
  resolveFocusedId,
  toggleExpanded,
  TREE_NAVIGATION_KEYS,
  upsertPage,
  withExpanded,
} from './tree-model.js';
export type {
  PlacedDatabase,
  TreeKeyResult,
  TreeNavigationKey,
  VisibleTreeNode,
} from './tree-model.js';
export { createInitialShellState, transition } from './shell-state.js';
export type { ShellEvent, ShellState } from './shell-state.js';
export { createShellStore } from './shell-store.js';
export type { PagesScope, ShellStore, ShellStoreOptions } from './shell-store.js';
export { SHELL_CSS } from './shell-styles.js';
export { SLASH_COMMANDS, filterSlashCommands, parseSlashTrigger } from './slash-menu.js';
export type { SlashCommand, SlashCommandId, SlashTrigger } from './slash-menu.js';
export type { PageAppearance, PageDto, PageKind, TrashedPageDto, WorkspaceDto } from './types.js';
export { App } from './app.js';
export type { AppProps } from './app.js';
export { createWebAuthClient } from './auth-client.js';
export type {
  AuthConfig,
  SessionProfile,
  SessionUser,
  WebAuthClient,
  WebAuthClientOptions,
} from './auth-client.js';
export { AuthGate } from './components/auth-gate.js';
export type { AuthGateProps } from './components/auth-gate.js';
export { SignInScreen } from './components/sign-in-screen.js';
export type { SignInScreenProps } from './components/sign-in-screen.js';
export { focusTreeItem, PageTree } from './components/page-tree.js';
export type { PageTreeProps } from './components/page-tree.js';
export { WorkspaceSwitcher } from './components/workspace-switcher.js';
export { RenameWorkspaceForm } from './components/rename-workspace-form.js';
export type { RenameWorkspaceFormProps } from './components/rename-workspace-form.js';
export { ADD_COLUMN_TYPES, validateNewColumnDraft } from './add-column-model.js';
export type { AddColumnType, NewColumnDraftResult } from './add-column-model.js';
export { buildCreateDatabaseInput, buildRowsQuery } from './database-client.js';
export { createDatabaseClient, renderCellValue } from './database-client.js';
export type { DatabaseItemDto, DatabasePropertyDto, DatabaseRowDto } from './database-client.js';
export type {
  BulkRowUpdate,
  CreateDatabaseRequest,
  CreateDatabaseViewRequest,
  DatabaseClient,
  DatabaseRowsPage,
  DatabaseType,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  DatabaseViewFilterDto,
  DatabaseViewSortDto,
  RowFilterParams,
  RowValues,
  RowsPageRequest,
} from './database-client.js';
export {
  ROWS_PAGE_SIZE,
  appendNewRows,
  failRowsRequest,
  finishRowsPage,
  firstRowsPaging,
  startRowsRequest,
} from './rows-paging.js';
export type { RowsPaging } from './rows-paging.js';
export { CSV_BYTE_ORDER_MARK, buildCsv, csvFileName } from './csv-export.js';
export { loadAllRows } from './export-rows.js';
export { ExportCsvButton } from './components/export-csv-button.js';
export type { ExportCsvButtonProps } from './components/export-csv-button.js';
export { buildUpdateValues, findClearError, initialEditDrafts } from './row-edit-model.js';
export type {
  BuildUpdateValuesResult,
  RowEditDraft,
  RowEditProperty,
  RowEditSource,
} from './row-edit-model.js';
export { DatabasePanel, boardCandidatesFor } from './components/database-panel.js';
export type { GroupCandidate } from './components/database-panel.js';
export { RenameDatabaseForm } from './components/rename-database-form.js';
export type { RenameDatabaseFormProps } from './components/rename-database-form.js';
export {
  FILTER_OPERATOR_LABELS,
  RELATIVE_DATE_LABELS,
  RELATIVE_DATE_VALUES,
  RELATIVE_DAY_VALUES,
  filterControlValue,
  filterOperatorLabel,
  filterOperatorsFor,
  filterValueControl,
  isDateFilterType,
  isRelativeDateValue,
  keepOrFirstOperator,
  operatorNeedsValue,
  relativeDateValuesFor,
  resolveFilterValue,
} from './filter-operators.js';
export type {
  FilterOperator,
  FilterValueControl,
  FilterValueResult,
  RelativeDateValue,
} from './filter-operators.js';
export { FORMULA_FUNCTIONS, FORMULA_FUNCTION_NAMES } from './formula-functions.js';
export type { FormulaFunctionHelp } from './formula-functions.js';
export {
  FORMULA_COLUMN_TYPES,
  applyFormulaSuggestion,
  formulaColumnChoices,
  formulaSuggestions,
  markFormulaError,
} from './formula-editor.js';
export type {
  FormulaColumnChoice,
  FormulaIssueMark,
  FormulaSuggestion,
  FormulaSuggestionSet,
} from './formula-editor.js';
export { buildFormulaPreview } from './formula-preview.js';
export type {
  FormulaPreview as FormulaPreviewData,
  FormulaPreviewOptions,
  FormulaPreviewRow,
} from './formula-preview.js';
export { FormulaEditor } from './components/formula-editor.js';
export type { FormulaEditorProps } from './components/formula-editor.js';
export { FormulaPreview } from './components/formula-preview.js';
export type { FormulaPreviewProps } from './components/formula-preview.js';
export { controlsToViewConfig, viewConfigToControls } from './saved-view-model.js';
export type { ViewControlOptions, ViewControls, ViewControlsResult } from './saved-view-model.js';
export {
  describeConfig,
  describeView,
  filterRequestFor,
  hasRelativeDateFilter,
  isViewRefused,
  planView,
  rowsErrorMessage,
} from './active-view.js';
export type { FilterRequest, ViewPlan } from './active-view.js';
export {
  NO_ROWS,
  firstPagePaging,
  isSameSource,
  loadFirstRows,
  loadRowsPage,
  loadRowsUpTo,
} from './rows-source.js';
export type { RowsClient, RowsSource } from './rows-source.js';
export { ROW_COUNT_DELAY_MS, countSourceRows, requestRowCount, rowCountText } from './row-count.js';
export type { RowCountClient } from './row-count.js';
export { RowCountStatus } from './components/row-count-status.js';
export type { RowCountStatusProps } from './components/row-count-status.js';
export {
  MAX_FILTER_LINES,
  MAX_SORT_LINES,
  NO_LINES,
  changeFilterLineColumn,
  linesStatus,
  linesToViewConfig,
  moveLineUp,
  sortLineColumns,
  storedViewRefusal,
  viewConfigToLines,
} from './view-lines.js';
export type {
  FilterLine,
  LinesConfigResult,
  LinesStatus,
  ViewLines,
  ViewLinesResult,
} from './view-lines.js';
export { MoreFiltersAndSorts } from './components/more-filters-and-sorts.js';
export type { MoreFiltersAndSortsProps } from './components/more-filters-and-sorts.js';
export { ActiveViewStatus } from './components/active-view-status.js';
export type { ActiveViewStatusProps } from './components/active-view-status.js';
export { SavedViews } from './components/saved-views.js';
export type { SavedViewsClient, SavedViewsProps } from './components/saved-views.js';
export { groupRowsForBoard, pickBoardGroupProperty } from './board-model.js';
export type { BoardColumn, BoardRowLike } from './board-model.js';
export {
  GRANT_LEVELS,
  createGrantClient,
  grantsVisibleForScope,
  isGrantLevel,
  parsePageGrantItems,
  parsePageGrantList,
} from './grant-client.js';
export type {
  GrantLevel,
  PageGrantItem,
  PageGrantList,
  PageGroupGrantItem,
} from './grant-client.js';
export { createWorkspaceAdminClient } from './workspace-admin-client.js';
export type {
  GroupMember,
  WorkspaceAdminClient,
  WorkspaceAdminClientOptions,
  WorkspaceGroup,
  WorkspaceMember,
} from './workspace-admin-client.js';
export { WorkspaceMembersSection } from './components/workspace-members-section.js';
export type { WorkspaceMembersSectionProps } from './components/workspace-members-section.js';
export { WorkspaceGroupsSection } from './components/workspace-groups-section.js';
export type { WorkspaceGroupsSectionProps } from './components/workspace-groups-section.js';
export { createApiTokenClient } from './api-token-client.js';
export type {
  ApiTokenClient,
  ApiTokenClientOptions,
  ApiTokenItem,
  CreatedApiToken,
} from './api-token-client.js';
export { ApiTokensSection } from './components/api-tokens-section.js';
export type { ApiTokensSectionProps } from './components/api-tokens-section.js';
export { PageSharingPanel } from './components/page-sharing-panel.js';
export { createPageVersionsClient } from './page-versions-client.js';
export type {
  CreatePageVersionsClient,
  PageVersionItem,
  PageVersionList,
  PageVersionSnapshot,
  PageVersionsClient,
  PageVersionsClientOptions,
} from './page-versions-client.js';
export {
  RESTORE_ORIGIN,
  SNAPSHOT_INTERVAL_MS,
  VersionSnapshotScheduler,
  changedBlocks,
  countBlocks,
  diffDocuments,
  documentFromSnapshot,
  editorDocOf,
  nodeText,
  rememberEditorDoc,
  restoreVersion,
  snapshotOfDoc,
} from './page-history.js';
export type { VersionSnapshotSchedulerOptions } from './page-history.js';
export { PageHistoryDialog } from './components/page-history-dialog.js';
export type { PageHistoryDialogProps } from './components/page-history-dialog.js';
export { createHttpImportClient } from './import-client.js';
export type {
  HttpImportClientOptions,
  SyntheticImportMetrics,
  SyntheticImportResponse,
} from './import-client.js';
export { ImportPanel } from './components/import-panel.js';
export type { ImportPanelProps } from './components/import-panel.js';
export { createBreadcrumbsClient } from './breadcrumbs-client.js';
export type {
  BreadcrumbItem,
  BreadcrumbsClient,
  BreadcrumbsClientOptions,
} from './breadcrumbs-client.js';
export { PageBreadcrumbs } from './components/page-breadcrumbs.js';
export type { PageBreadcrumbsProps } from './components/page-breadcrumbs.js';
export { createHttpSearchClient } from './search-client.js';
export type { HttpSearchClientOptions } from './search-client.js';
export { PageSearchPanel } from './components/page-search-panel.js';
export type { PageSearchPanelProps } from './components/page-search-panel.js';
export { TOOLBAR_ACTIONS, isToolbarActionActive, runToolbarAction } from './format-toolbar.js';
export type { ToolbarActionId, ToolbarActionMeta } from './format-toolbar.js';
export { FormatToolbar } from './components/format-toolbar.js';
export type { FormatToolbarProps } from './components/format-toolbar.js';
