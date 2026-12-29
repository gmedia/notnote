# @notnote/sdk

HTTP client for the NotNote API.

```ts
import { createClient } from '@notnote/sdk';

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

## Pages

`list`, `create`, `rename`, `move`, `delete` and `breadcrumbs`.

```ts
const plan = await client.pages.create(workspace.id, { title: 'Plan' });
const notes = await client.pages.create(workspace.id, { title: 'Notes', parentId: plan.id });

const { ancestors } = await client.pages.breadcrumbs(workspace.id, notes.id); // [plan]
await client.pages.move(notes.id, null); // to the root of the workspace
await client.pages.delete(plan.id); // only a page without child pages
```

## Search

```ts
const { pages } = await client.search(workspace.id, 'notes');
```

The API searches page titles and returns at most 50 pages.

## Databases

`list`, `create`, `get`, `rename`, `addProperty`, `reorderProperties`, `renameProperty` and `deleteProperty`. A database has a data source, and the methods for its properties, rows and views take the `dataSourceId`.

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

- Pass property names as they are; the client encodes them for the path. A property with the name `.` or `..` cannot be renamed or deleted this way, because URLs drop these segments.
- `deleteProperty` also deletes the value in every row, and the values cannot be restored. The API refuses it with status `409` for the title and for a property that a filter or sort of a saved view uses.

`DATABASE_PROPERTY_TYPES` lists all property types.

## Rows

`list`, `listPage`, `all`, `get`, `add`, `addMany`, `update` and `delete`.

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

## Views

`list`, `create`, `update`, `duplicate`, `delete`, `rows` and `allRows`. A saved view has up to 20 filters and 5 sorts, in the same form as above.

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

`rows` returns one page. `allRows` reads every row of the view with the same rules as `rows.all`.

`update` without a `config` changes only the name.

## Options

The last argument of every method is optional and takes `signal` and `timeoutMs`. Reading methods also take `maxRetries`:

```ts
await client.pages.list(workspace.id, { timeoutMs: 5_000, maxRetries: 2 });
```

Methods that change something are never repeated automatically, also when the client was created with `maxRetries`.

## Errors

A failed call rejects with a `NotNoteError`, which has a stable `code`. When the caller aborts, it rejects with the reason of the signal instead.

| Code                    | Meaning                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `invalid_id`            | An ID is empty or has characters other than letters, digits and hyphens. No request was sent.              |
| `invalid_query`         | A query, filter, sort or view config is incomplete or has an unknown part. No request was sent.            |
| `invalid_property_name` | The name of a property to rename or delete is empty, `.`, `..` or not valid Unicode. No request was sent.  |
| `invalid_response`      | The response does not have the expected shape. A change may have been made. Extra fields are not an error. |
| `http_error`            | The API answered with an error. The error is a `NotNoteHttpError` with `status`.                           |
| `timeout`               | The call did not finish within `timeoutMs`.                                                                |
| `network_error`         | The request could not be sent, or the connection was lost.                                                 |

`client.request()` sends any other request. It does not check the shape of the response.

The other methods call `client.request`, so code that replaces it on the client, for example to log requests, sees their calls too. The exception is `members.add`: it needs the status of the response, which `request` does not return. To see every request, pass your own `fetchImpl` to `createClient`.
