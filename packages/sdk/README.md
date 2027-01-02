# @notnote/sdk

HTTP client for the NotNote API.

```ts
import { createClient, NotNoteHttpError, readRowValue } from '@notnote/sdk';

const client = createClient({ baseUrl: 'http://127.0.0.1:4000', token: 'stub:alice' });
```

## Workspaces

`list`, `create`, `get` and `rename`.

```ts
const workspace = await client.workspaces.create({ name: 'Team', slug: 'team' });
await client.workspaces.rename(workspace.id, 'Product team');
```

## Members

`list` and `add`.

```ts
const { members } = await client.members.list(workspace.id);
const { member, added } = await client.members.add(workspace.id, userId);
```

`add` takes the ID of an existing user. `added` is `false` when the user already was a member.

## Groups

`list`, `create`, `rename`, `remove`, `addMember` and `removeMember`.

```ts
const { groups } = await client.groups.list(workspace.id);
const group = await client.groups.create(workspace.id, 'Editors');
await client.groups.rename(workspace.id, group.id, 'Reviewers');
await client.groups.addMember(workspace.id, group.id, userId);
await client.groups.removeMember(workspace.id, group.id, userId);
await client.groups.remove(workspace.id, group.id);
```

A group belongs to one workspace and its members are workspace members. `addMember` and `removeMember` are idempotent and return nothing. All group changes need an unrestricted member (a member with no grant below `manage`, including grants received through groups); any member may list groups. Deleting a group also removes its members and its grants.

### Group grants

Pages and databases accept grants for a group as well as for a user. A user's explicit grant at a target wins over group grants; without one, the highest-ranked group grant wins (`none` ranks lowest, so `none` in one group does not override a positive grant in another group).

```ts
await client.pages.setGroupGrant(pageId, groupId, 'read', { workspaceId: workspace.id });
await client.pages.removeGroupGrant(pageId, groupId, { workspaceId: workspace.id });
const { grants, groupGrants } = await client.pages.listGrants(pageId, {
  workspaceId: workspace.id,
});

await client.databases.setGroupGrant(workspace.id, databaseId, groupId, 'edit');
await client.databases.removeGroupGrant(workspace.id, databaseId, groupId);
const databaseGrants = await client.databases.listGrants(workspace.id, databaseId);
```

`groupGrants` is optional in the list types because an older API leaves it out. `setGroupGrant` needs `manage` on the page or database and is never repeated automatically.

## Pages

`list`, `create`, `update`, `rename`, `move`, `delete`, `trash`, `restore`, `deletePermanently`, `listTrash`, `breadcrumbs`, `duplicate`, `bulkMove`, `emptyTrash`, `setSearchText`, `listGrants`, `setGroupGrant` and `removeGroupGrant`.

```ts
const plan = await client.pages.create(workspace.id, { title: 'Plan' });
const notes = await client.pages.create(workspace.id, { title: 'Notes', parentId: plan.id });

const { ancestors } = await client.pages.breadcrumbs(workspace.id, notes.id); // [plan]
await client.pages.move(notes.id, null); // to the root of the workspace
await client.pages.update(notes.id, { icon: '📝', cover: 'https://images.example/notes.png' });
await client.pages.update(notes.id, { cover: null }); // removes the cover, keeps the rest
```

- `update` takes `title`, `parentId`, `icon` and `cover`, and sends only the fields that are given. `create` takes the same fields.
- `icon` is one emoji and `cover` an http or https URL. Both are missing in the pages of an older API.
- Load a cover only with `<img referrerpolicy="no-referrer">`, never through CSS or as HTML text, because any editor can choose its host.

### Trash

```ts
await client.pages.trash(plan.id); // with everything below it
const { pages: trashed } = await client.pages.listTrash(workspace.id);
for (const { title, trashedAt, restoresToRoot } of trashed) {
  console.log(title, trashedAt, restoresToRoot);
}
await client.pages.restore(plan.id);

const draft = await client.pages.create(workspace.id, { title: 'Draft' });
await client.pages.trash(draft.id);
await client.pages.deletePermanently(draft.id); // cannot be undone
```

| Method              | Works for a page                            | Can be undone       |
| ------------------- | ------------------------------------------- | ------------------- |
| `trash`             | outside the trash, with everything below it | yes, with `restore` |
| `deletePermanently` | in the trash, with everything below it      | no                  |
| `delete`            | outside the trash, without child pages      | no                  |

When `restoresToRoot` is `true`, the parent is in the trash too. A restore then moves the page to the root, where it has the access of a root page, so warn the user first.

### Duplicate, bulk move and empty trash

`duplicate` takes `pageId` first and `workspaceId` in its options (along with `includeChildren`, `signal` and `timeoutMs`). `bulkMove` and `emptyTrash` take one object with `workspaceId` plus their fields and options:

```ts
const copy = await client.pages.duplicate(plan.id, {
  workspaceId: workspace.id,
  includeChildren: true, // default true; false copies only the page itself
}); // 201: { ...Page, copiedPageIds, skipped }

const moved = await client.pages.bulkMove({
  pageIds: [notes.id, copy.id],
  parentId: plan.id, // null moves to the workspace root
  workspaceId: workspace.id,
}); // { moved: string[], skipped: number }

const emptied = await client.pages.emptyTrash({ workspaceId: workspace.id }); // { deleted, skipped }
```

- `duplicate` copies the title, icon, cover, page content and readable children into the same parent. `copiedPageIds` lists every created page ID in depth-first order, starting with the root copy (which is also returned as the page fields). `skipped` counts unreadable child subtrees (at their top unreadable child) plus copies whose content failed to copy. Over 500 pages fails with `400 duplicate_limit_exceeded` and writes nothing; a server without atomic updates append fails with `501 duplicate_store_unsupported` before writing.
- `bulkMove` sends only `{ pageIds, parentId }` to the API (`workspaceId` and `signal`/`timeoutMs` stay out of the body). It takes 1 to 100 page IDs (`invalid_input` before a request for other lengths, `invalid_id` for IDs with unsafe path characters). The API expects UUIDs, deduplicates and lowercases them. `moved` lists only the IDs this call actually moved (so a repeat call gives `moved: []`); every other unique requested ID counts once in `skipped`, so `moved.length + skipped` equals the number of unique requested IDs. Moves already in the trash, cycles and hidden pages are skipped, while an invalid `parentId` fails with `400 invalid_parent` or an unreadable one with `403`.
- `emptyTrash` permanently deletes every trash entry the caller can delete and returns `{ deleted, skipped }` (trash entries removed vs entries left in the trash). It cannot be undone and is never retried. If the API fails part-way (`500 trash_empty_failed`), subtrees removed before the failure stay removed and the error message reports the counts so far.

## Favorites

`list`, `add`, `remove` and `reorder`. Each member has their own favorites in each workspace.

```ts
await client.favorites.add(workspace.id, plan.id); // at the end
await client.favorites.add(workspace.id, notes.id);
await client.favorites.reorder(workspace.id, [notes.id, plan.id]);
const { favorites } = await client.favorites.list(workspace.id); // [notes, plan]
await client.favorites.remove(workspace.id, plan.id);
```

`reorder` takes the IDs of all favorites that `list` returns, each once. A favorite in the trash is left out of the list and returns to its place after a restore.

## Search

```ts
const { pages } = await client.search(workspace.id, 'notes');
for (const page of pages) console.log(page.title, page.snippet);
```

The API searches page titles and stored page text and returns at most 50 pages. A page that matched only in its text carries `snippet` (at most 160 characters, with `…` where the text was cut); a title match has no `snippet`.

The web client pushes the plain text of a page for content search with `pages.setSearchText(pageId, text, { workspaceId })`. `text` is at most 100,000 characters; `""` clears the content match. It returns nothing on success, needs `edit` access, and is never retried automatically.

```ts
await client.pages.setSearchText(notes.id, 'Plan notes and next steps', {
  workspaceId: workspace.id,
});
```

## Databases

`list`, `create`, `get`, `rename`, `duplicate`, `addProperty`, `reorderProperties`, `renameProperty`, `updateProperty`, `deleteProperty`, `listGrants`, `setGroupGrant` and `removeGroupGrant`. A database has a data source, and the methods for its properties, rows and views take the `dataSourceId`.

```ts
const tasks = await client.databases.create(workspace.id, {
  title: 'Tasks',
  properties: [
    { name: 'Name', type: 'title' },
    { name: 'Cost', type: 'number' },
    { name: 'Tags', type: 'multi_select' },
  ],
});
await client.databases.addProperty(workspace.id, tasks.dataSourceId, {
  name: 'Done',
  type: 'checkbox',
});
await client.databases.addProperty(workspace.id, tasks.dataSourceId, { name: 'Old', type: 'text' });
await client.databases.renameProperty(workspace.id, tasks.dataSourceId, 'Old', 'Notes / links');
await client.databases.deleteProperty(workspace.id, tasks.dataSourceId, 'Notes / links');
```

- Pass property names as they are; the client encodes them for the path. A property with the name `.` or `..` cannot be renamed, changed or deleted this way, because URLs drop these segments.
- `create` accepts an optional `parentId` (a live page the caller may edit) to place the database inside a page; without it, or with `null`, the database is at the workspace root. A database answer has `parentId` only while that page is live and readable by the caller, and never a `null` placeholder. `duplicate` copies `parentId` only while the caller may still read the page; otherwise the copy is at the root.
- `deleteProperty` also deletes the value in every row, and the values cannot be restored. The API refuses it with status `409` for the title and for a property that a saved view, a rollup or a formula uses.

`DATABASE_PROPERTY_TYPES` lists all property types.

### Options, relations and computed properties

```ts
const { dataSourceId: customers } = await client.databases.create(workspace.id, {
  title: 'Customers',
  properties: [{ name: 'Name', type: 'title' }],
});

// A property with options
await client.databases.addProperty(workspace.id, customers, {
  name: 'Status',
  type: 'select',
  config: {
    options: [
      { name: 'Lead', color: 'gray' },
      { name: 'Lost', color: 'red' },
    ],
  },
});
await client.databases.updateProperty(workspace.id, customers, 'Status', {
  options: [{ name: 'Prospect', color: 'blue' }],
  renames: [{ from: 'Lead', to: 'Prospect' }], // also in all rows and view filters
  removeFromRows: true, // takes 'Lost' out of all rows, which cannot be undone
});

// A relation, and values that are computed from it and from the row
await client.databases.addProperty(workspace.id, customers, {
  name: 'Tasks',
  type: 'relation',
  config: { dataSourceId: tasks.dataSourceId },
});
await client.databases.addProperty(workspace.id, customers, {
  name: 'Total',
  type: 'rollup',
  config: { relation: 'Tasks', property: 'Cost', function: 'sum' },
});
await client.databases.addProperty(workspace.id, customers, {
  name: 'Label',
  type: 'formula',
  config: { expression: 'prop("Name")' },
});
```

- `updateProperty` replaces the whole config. The config of a relation cannot be changed.
- Without `removeFromRows`, the API refuses to remove an option that a row uses, with status `409`.
- `isKnownProperty(property)` tells whether this version knows the type. After it, a comparison of `property.type` also gives the type of `property.config`. A newer API can have other types; their `config` is `unknown`.
- `config` is missing in the answers of an older API, and `{}` for a relation, rollup or formula whose stored config is not valid any more.

### Duplicate

`duplicate` copies a database and its properties. With `includeRows: true` (the default on the API) it also copies readable rows and their page content; `false` copies only the schema. It is never retried automatically.

```ts
const copy = await client.databases.duplicate(workspace.id, tasks.id, {
  includeRows: false, // true by default: also copies readable rows and their page content
});
console.log(copy.id, copy.dataSourceId, copy.title, copy.copiedRows, copy.skipped);
```

- The answer has `id`, `dataSourceId`, `title`, `properties`, `copiedRows` and `skipped` (rows the caller cannot see). Unknown extra fields are kept.
- More than 2,000 rows fails with `400 duplicate_limit_exceeded` and writes nothing. If copying row page content fails after the database copy, the API answers `500 duplicate_content_failed` and the duplicate is incomplete.

## Rows

`list`, `listPage`, `all`, `query`, `queryAll`, `count`, `get`, `add`, `addMany`, `update`, `updateMany`, `delete`, `deleteMany` and `duplicate`.

```ts
const { dataSourceId } = tasks;
const row = await client.rows.add(workspace.id, dataSourceId, { Name: 'Plan', Cost: 20 });
await client.rows.addMany(workspace.id, dataSourceId, [
  { Name: 'Build', Cost: 50, Tags: ['code'] },
  { Name: 'Test' },
]); // 1 to 50 rows, all or none
await client.rows.update(workspace.id, dataSourceId, row.id, { Done: true });

const query = {
  filter: { prop: 'Cost', op: 'gte', value: 10 },
  sort: { prop: 'Cost', order: 'desc' },
} as const;
for await (const { values } of client.rows.all(workspace.id, dataSourceId, query)) {
  console.log(values['Name']);
}
```

- `all` reads every row and loads the next page only when it is needed. Pages are not a snapshot: when others change the data during the iteration, rows can be missed. The options apply to each request.
- `listPage` also takes `limit` (at most 200) and `offset`, and returns `nextOffset`, which is `null` on the last page.
- `list` returns at most 200 rows and does not tell whether there are more.

The `value` of a filter is a string, a finite number, a boolean or `null`, and is sent as text: `10` as `'10'`, and `null` as `'null'`. To find rows without a value, use `is_empty`. `ROW_FILTER_OPS` lists all operators; `is_empty` and `is_not_empty` need no value.

### Read and write values

A row has its values by name, but not their types, so they are `unknown`. `readRowValue` takes the row and a property, checks the value and returns it with its type:

```ts
const task = await client.rows.add(workspace.id, dataSourceId, { Name: 'Call', Cost: 5 });
const customer = await client.rows.add(workspace.id, customers, {
  Name: 'Ada',
  Status: 'Prospect',
  Tasks: [task.id], // the IDs of the rows to link
});

const links = readRowValue(customer, { name: 'Tasks', type: 'relation' });
console.log(links?.items[0]?.title, links?.hiddenCount); // 'Call' 0
const total = readRowValue(customer, { name: 'Total', type: 'rollup' });
console.log(total?.value); // 5

await client.rows.update(workspace.id, customers, customer.id, { Tasks: null }); // no links
```

| Type                               | Value that is read                                                                                           | Value to write       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------- |
| `number`                           | number                                                                                                       | the same             |
| `checkbox`                         | boolean                                                                                                      | the same             |
| `multi_select`                     | list of option names                                                                                         | the same             |
| `relation`                         | `{ items: [{ rowId, title }], hiddenCount }`                                                                 | list of row IDs      |
| `rollup`                           | `{ type, value }` with the type `number`, `date` or `list`, or `null`                                        | none, it is computed |
| `formula`                          | `{ type, value }` with the type `number`, `text`, `checkbox`, `date` or `list`, or `{ type: 'error', code }` | none, it is computed |
| `created_time`, `last_edited_time` | ISO 8601 text in UTC                                                                                         | none, it is computed |
| every other type                   | text                                                                                                         | the same             |

- `readRowValue` returns `undefined` when the row has no value, and the value as `unknown` for a type that this version does not know. It throws `invalid_response` when the value does not fit the type.
- `null` removes a value in `update` and `updateMany`, except of a title or a checkbox. A new row leaves the value out instead.
- The list of a relation replaces the links. Links to rows that the caller may not see stay; `hiddenCount` is their number.
- The types refuse the objects of computed values. A time is text like any other, so only the API refuses it, with status `400`.

### Several filters and sorts

```ts
const filters = [
  { prop: 'Cost', op: 'gte', value: 10 },
  { prop: 'Done', op: 'neq', value: true },
] as const;
const sorts = [
  { prop: 'Cost', order: 'desc' },
  { prop: 'Name', order: 'asc' },
] as const;

const { count } = await client.rows.count(workspace.id, dataSourceId, { filters });
const { rows, nextOffset } = await client.rows.query(workspace.id, dataSourceId, {
  filters,
  sorts,
  limit: 50,
});
for await (const { values } of client.rows.queryAll(workspace.id, dataSourceId, {
  filters,
  sorts,
})) {
  console.log(values['Name']);
}
```

- A row must match all filters, at most 20. The first of at most 5 sorts is the most significant one.
- `query` returns one page like `listPage`, and `queryAll` reads every row with the same rules as `all`.
- `count` takes only `filters`. The number can change before the next request.

### Bulk changes

```ts
const expensive = rows.map(({ id }) => id);
await client.rows.updateMany(
  workspace.id,
  dataSourceId,
  expensive.map((rowId) => ({ rowId, values: { Done: true, Tags: null } })),
);

const copy = await client.rows.duplicate(workspace.id, dataSourceId, row.id); // 'Plan (copy)'
try {
  await client.rows.deleteMany(workspace.id, dataSourceId, [copy.id, row.id]);
} catch (error) {
  if (error instanceof NotNoteHttpError && error.index !== undefined) {
    console.error(`Nothing was deleted, because item ${error.index} failed`);
  }
}
```

- `updateMany` and `deleteMany` take 1 to 50 rows and change all of them or none. More than 50 are refused with `invalid_input` before a request; the client does not split them, because the parts would not be all or none.
- When one item is the reason of a failure, the error has its `index`, counted from 0.
- `duplicate(workspaceId, dataSourceId, rowId)` copies the values of a row with ` (copy)` after the title, not the content of its page.

### Duplicate selected rows

```ts
const copies = await client.rows.duplicate(dataSourceId, {
  workspaceId: workspace.id,
  rowIds: [row.id, other.id],
});
console.log(copies.created, copies.skipped, copies.failures);
// created: [{ rowId, pageId }], failures: [{ rowId, reason }]
```

- `rows.duplicate(dataSourceId, { workspaceId, rowIds, signal, timeoutMs })` duplicates selected rows in one call and copies each source page's content. The workspace-first shape `rows.duplicate(workspaceId, dataSourceId, { rowIds, ...options })` is also accepted.
- The answer is `{ created, skipped, failures }`: `created` lists the new row and page IDs in deduplicated request order, `skipped` counts requested IDs that are not visible rows of this data source, and `failures` lists rows whose page content could not be copied. Unknown extra fields are kept.
- Every ID is checked with `checkedId` (`invalid_id` before a request), and `rowIds` must be a list (`invalid_input`). The SDK does not cap the list below the API limit of 100; larger or empty lists are sent and the API's `400 invalid_body` stays readable on `error.cause`. Duplication is never retried automatically.

### CSV export and import

`exportCsv` downloads `GET .../rows.csv` as text. `importCsv` sends CSV text or UTF-8 bytes to `POST .../rows.csv` with `content-type: text/csv; charset=utf-8`.

```ts
const exported = await client.rows.exportCsv(workspace.id, dataSourceId, {
  filter: { prop: 'Status', op: 'eq', value: 'Done, today ✓' },
  sort: { prop: 'Name', order: 'asc' },
  limit: 1000,
  offset: 0,
  escape: false, // sends escape=none; true (default) guards formula prefixes
});
console.log(exported.fileName, exported.truncated, exported.csv); // fileName is null when absent

const imported = await client.rows.importCsv(
  workspace.id,
  dataSourceId,
  'Name,Cost\r\nPlan,20\r\n',
  {
    atomic: true, // one failed row creates no rows
    titleColumn: 'Name', // header for titles when no column maps to the title property
  },
);
console.log(
  imported.created,
  imported.failed,
  imported.skippedColumns,
  imported.failures,
  imported.warnings,
);
```

- `exportCsv` takes `filter` and `sort` in the same shape as `rows.list` and maps them to the server's `filterProp`/`op`/`value`/`sortProp`/`order` query keys. `limit` is 1 to 50,000 (50,000 by default), `offset` is 0 to 1,000,000 (0 by default), and `escape: false` sends `escape=none`. It reads `x-truncated` (`true`/`false`) and the file name from `content-disposition` (`filename*` preferred, then `filename`). It retries transient failures like other reads.
- `importCsv` accepts a `string` (encoded as UTF-8 with `TextEncoder`) or `Uint8Array`, sends `atomic` and `titleColumn` only when given, and returns `{ created, failed, skippedColumns, failures, warnings }`. `failures` holds at most 100 `{ row, reason }` entries. It is never retried automatically; `atomic: true` with failed rows rejects with `400 invalid_csv_rows`.
- Both methods check IDs with `invalid_id` before any request and reject wrong response shapes with `invalid_response`; unknown extra response fields are kept.

## Views

`list`, `create`, `update`, `duplicate`, `delete`, `rows`, `allRows` and `countRows`. A saved view has up to 20 filters and 5 sorts, in the same form as above.

```ts
const view = await client.views.create(workspace.id, dataSourceId, {
  name: 'Expensive',
  config: { filters: [query.filter], sorts: [query.sort] },
});
const page = await client.views.rows(workspace.id, dataSourceId, view.id, { limit: 50 });
for await (const { values } of client.views.allRows(workspace.id, dataSourceId, view.id)) {
  console.log(values['Name']);
}
```

`rows` returns one page. `allRows` reads every row of the view with the same rules as `rows.all`. `countRows` returns `{ count }`, the number of rows that match the filters of the view.

`update` without a `config` changes only the name.

The `config` can have a `layout`:

```ts
await client.views.create(workspace.id, customers, {
  name: 'Pipeline',
  config: {
    filters: [],
    sorts: [],
    layout: { type: 'board', groupBy: 'Status', hidden: ['Total'], widths: { Name: 240 } },
  },
});
```

- The type is `table`, `board` or `list`. Only a `board` has a `groupBy`, the name of a `select`, `status` or `checkbox` property.
- An `update` with a `config` without `layout` keeps the layout. With one, it replaces the whole layout.
- `rows.query` takes no layout, so pass it only the `filters` and `sorts` of a view.

## Comments

`listThreads`, `createThread`, `reply`, `edit`, `delete`, `resolve`, `reopen` and the async iterator `allThreads`. Comment routes live below a workspace, so `workspaceId` goes in the options of every method; `pageId` is the first argument.

```ts
import { commentText, isKnownCommentPart } from '@notnote/sdk';

const thread = await client.comments.createThread(
  page.id,
  {
    parts: [
      { type: 'text', text: 'Can you check this, ' },
      { type: 'mention', userId: budiId },
    ],
    // anchor: { id: 'mark-1', quote: 'the marked text' } names a text mark; omit it for the whole page
  },
  { workspaceId: workspace.id },
);
const first = thread.comments[0];
if (first) console.log(commentText(first)); // 'Can you check this, @Budi' (from displayName)

const { threads, nextCursor } = await client.comments.listThreads(page.id, {
  workspaceId: workspace.id,
  state: 'open', // 'open' (default on the API), 'resolved' or 'all'
  limit: 100, // comments per answer, 1 to 100
});
for (const thread of threads) {
  for (const comment of thread.comments) {
    if (comment.deleted) continue; // empty place left by a deleted first comment: author null, parts []
    console.log(commentText(comment.parts, { [budiId]: 'Budi' })); // names by user ID also work
  }
}
for await (const whole of client.comments.allThreads(page.id, { workspaceId: workspace.id })) {
  console.log(whole.id, whole.commentCount, whole.comments.length);
}
```

- `commentText(body, names)` takes `names` as a `Record` or `Map` by user ID, or any iterable of `{ userId, displayName }` (such as `members` from `client.members.list`). Without a matching name it uses the mention's `displayName`, then `'@'`. A mention of a person who left without writing here has `displayName: null`.
- `reply(pageId, threadId, parts, options)` returns the new `Comment`; `edit(pageId, threadId, commentId, parts, options)` replaces its parts; `delete(pageId, threadId, commentId, options)` returns `void`.
- `resolve` and `reopen` return `CommentThread` without `comments`. Replying to a resolved thread fails with `409 thread_resolved`.
- `listThreads` returns `nextCursor` of the API (`string | null`) to pass as `cursor`. `limit` counts comments, so one long thread can span two answers. `allThreads(pageId, options)` reads every answer (starting at `options.cursor` when given), yields each thread once with the comments of all answers that held it, and stops on `nextCursor: null` or a repeated cursor. Pages are not a snapshot, and the options apply to each request.

## Inbox

`list`, `unreadCount`, `markRead`, `markAllRead` and the async iterator `allEntries`. Each member has their own inbox per workspace.

```ts
const unread = await client.inbox.unreadCount({ workspaceId: workspace.id }); // { count }
const { entries, nextCursor } = await client.inbox.list({
  workspaceId: workspace.id,
  limit: 50,
});
for (const entry of entries) {
  // entry.kind is 'mention' | 'reply' (or another string from a newer API)
  console.log(entry.kind, entry.page.title, commentText(entry.comment), entry.readAt);
  await client.inbox.markRead(entry.id, { workspaceId: workspace.id });
}
for await (const entry of client.inbox.allEntries({ workspaceId: workspace.id })) {
  console.log(entry.id);
}
await client.inbox.markAllRead({ workspaceId: workspace.id }); // visible entries only
```

- Entries are newest first, and `unreadCount` returns `{ count }` of the unread entries the caller may see now. Entries on a page in the trash or denied to the caller are left out.
- `isKnownCommentPart(part)` narrows a part to `text` or `mention`; a part of an unknown kind is allowed and its other fields are `unknown`. `isKnownInboxEntry(entry)` narrows `entry.kind` to `'mention' | 'reply'`; any other string kind is allowed (`UnknownInboxEntry`, whose other fields are typed `unknown`).
- `allEntries` walks all answers with `nextCursor` and stops on `nextCursor: null` or a repeated cursor, like `allThreads`.

## Files

`upload`, `details`, `download` and `delete` on `client.files`. Files belong to one page, and all routes are under `/v1/workspaces/:workspaceId/pages/:pageId/files`, so `workspaceId` and `pageId` come first on every method and options with `signal`, `timeoutMs` (`maxRetries` on reads) come last:

```ts
const page = await client.pages.create(workspace.id, { title: 'Assets' });

// Upload bytes: `body` is a Blob or Uint8Array (no Node Buffer needed). Returns PageFile metadata.
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const uploaded = await client.files.upload(
  workspace.id,
  page.id,
  { body: png, name: 'logo.png' }, // or body: new Blob([png], { type: 'image/png' })
); // { id, pageId, name, type, size, sha256, createdAt }

// Metadata from the server (not from what a page wrote in text).
const info = await client.files.details(workspace.id, page.id, uploaded.id);

// Download bytes back with response metadata.
const got = await client.files.download(workspace.id, page.id, uploaded.id);
console.log(got.bytes instanceof Uint8Array, got.bytes.byteLength === info.size);
console.log(got.contentType, got.name, got.etag); // 'image/png', 'logo.png', '"<sha256>"' for a PNG

// Remove a file from its page.
await client.files.delete(workspace.id, page.id, uploaded.id);
```

- **Upload format and headers:** the raw file bytes are the HTTP request body (`POST .../files?name=<url-encoded name>`) — never multipart and never JSON. The file name goes only in the `?name=` query parameter because `uploadFile` in `apps/api/src/file-routes.ts` reads `new URL(request.url).searchParams.get('name')` (the same contract the web `file-client.ts` uses); `file-routes.ts` does not read a file-name header, and cross-origin CORS preflight in `server.ts` allows only `authorization, content-type`, so no custom file-name header (such as `x-file-name`) is added — cross-origin browser uploads therefore pass preflight without any server CORS change. The only request headers set for upload are `content-type` (`blob.type` when non-empty, else `application/octet-stream`), `accept` (`application/json`) and `authorization` (bearer token when configured); fetch sets `Content-Length` itself from the byte body, which the API requires — do not set `Content-Length` manually. For a `Blob`, the client reads `await blob.arrayBuffer()` into a `Uint8Array`; `Uint8Array` bodies are sent directly. The API ignores the sent `Content-Type` and measures `type` (magic bytes; images get their image type, everything else `application/octet-stream`), `size` and `sha256` itself, and cleans `name` (unsafe characters become `_`, max 200 characters, `'file'` when blank). `upload` returns that stored `PageFile`, so `result.name` can differ from the name you sent.
- **What routes exist:** the API has no list-files route, so there is no `files.list`. Check storage availability and per-file limit with `client.request('/v1/file-settings')` (`{ uploads: boolean, maxBytes: number }`). Uploads need `edit` on the page; `details` and `download` need `read`; `delete` needs `edit` and answers `204` (`undefined`). A file on a trashed or inaccessible page, or belonging to another page, answers `404 file_not_found`. Without file storage configured the API answers `501 storage_not_configured`. Over the limit fails with `413 file_too_large`; a lost connection during streaming is a `network_error` (for downloads) or `http_error`/`network_error` depending on where it failed.
- **Download result:** `download` returns `{ bytes, contentType, name, etag }`: `bytes` is always a `Uint8Array` of the exact response bytes (an empty file gives an empty `Uint8Array`), `contentType` is the `Content-Type` header (`null` if absent), `name` is decoded from `Content-Disposition` (UTF-8 `filename*` preferred with case-insensitive parameter/charset names and optional language tag, then quoted or unquoted `filename` with `\` escapes decoded, else `null`; download sends `accept: application/octet-stream`) and `etag` is the `ETag` header (the quoted SHA-256 on this API, `null` if absent). Show `name` only as text. On download the API serves only PNG, JPEG, GIF, WebP and AVIF as `inline` image types; everything else (including SVG, HTML and PDF) is `application/octet-stream` as an `attachment` — keep it that way in UIs and never render downloaded bytes as HTML.
- **Retries and IDs:** `details` and `download` are reads and retry `429`/`5xx` and `network_error` according to `maxRetries` (per call or on `createClient`), with the same backoff, timeout and abort rules as other reads. `upload`, `delete`, `duplicate`, `bulkMove` and `emptyTrash` are never retried automatically, even when `createClient` was given `maxRetries`. All path IDs go through `checkedId` (`invalid_id` before any request). HTTP errors are `NotNoteHttpError` with the `Response` on `error.cause`, so `await error.cause.json()` still reads the API error code (`file_not_found`, `file_too_large`, `storage_not_configured`, `duplicate_limit_exceeded`, `trash_empty_failed`, etc.).

## Options

Methods take options with `signal` and `timeoutMs` as their last argument (optional on earlier groups and on `files` and the new `pages` methods — `pages.duplicate`/`bulkMove`/`emptyTrash` also need `workspaceId` inside that object; `workspaceId` options are required on `comments` and `inbox`). Reading methods (`pages.list`, `files.details`, `files.download`, etc.) also take `maxRetries`:

```ts
await client.pages.list(workspace.id, { timeoutMs: 5_000, maxRetries: 2 });
```

Methods that change something are never repeated automatically, also when the client was created with `maxRetries`.

## Errors

A failed call rejects with a `NotNoteError`, which has a stable `code`. When the caller aborts, it rejects with the reason of the signal instead.

| Code                    | Meaning                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_id`            | An ID (including every `bulkMove` `pageIds` entry — sparse holes are rejected too) is empty or has characters other than letters, digits and hyphens. No request was sent.                                                                                                                                                      |
| `invalid_query`         | A query, filter, sort or view config is incomplete or has an unknown part. No request was sent.                                                                                                                                                                                                                                 |
| `invalid_input`         | A bulk change has more than 50 items, the order of favorites is not a list, `bulkMove` `pageIds` is not a list of 1 to 100 IDs, row duplication `rowIds` is not a list, `duplicate` `includeChildren` is not a boolean, or an upload input/body is not a string `name` with a `Blob` or `Uint8Array` body. No request was sent. |
| `invalid_property_name` | The name of a property to rename, change or delete is empty, `.`, `..` or not valid Unicode. No request was sent.                                                                                                                                                                                                               |
| `invalid_response`      | The response does not have the expected shape. A change may have been made. Extra fields are not an error. Also thrown by `readRowValue`.                                                                                                                                                                                       |
| `http_error`            | The API answered with an error. The error is a `NotNoteHttpError` with `status`, and with `index` when one item of a bulk change failed.                                                                                                                                                                                        |
| `timeout`               | The call did not finish within `timeoutMs`.                                                                                                                                                                                                                                                                                     |
| `network_error`         | The request could not be sent, or the connection was lost.                                                                                                                                                                                                                                                                      |

`http_error` never hides the error code of the API: `error.cause` is the `Response` with its body unread, so `await error.cause.json()` gives `{ error: { code, message } }` (such as `thread_resolved`, `thread_not_found`, `comment_not_found`, `thread_limit_reached`, `notification_not_found` or `mention_not_allowed`), or `{ error: 'forbidden' }` for `403`. Also `state` or `limit` outside what the comments and inbox routes accept fails with `invalid_query` before a request.

`client.request()` sends any other request. It does not check the shape of the response.

Most methods call `client.request`, so code that replaces it on the client, for example to log requests, sees their calls too (including `files.upload`, `files.details`, `files.delete` and all `pages` methods). The exceptions are `members.add` (it needs the status of the response, which `request` does not return) and `files.download` (it reads raw bytes and response headers rather than JSON). Both use the same internal transport for base URL, auth headers, timeouts, aborts and retry rules. To see every request, pass your own `fetchImpl` to `createClient`.
