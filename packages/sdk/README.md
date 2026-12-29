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

## Options

The last argument of every method is optional and takes `signal` and `timeoutMs`. Reading methods also take `maxRetries`:

```ts
await client.pages.list(workspace.id, { timeoutMs: 5_000, maxRetries: 2 });
```

Methods that change something are never repeated automatically, also when the client was created with `maxRetries`.

## Errors

A failed call rejects with a `NotNoteError`, which has a stable `code`. When the caller aborts, it rejects with the reason of the signal instead.

| Code               | Meaning                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `invalid_id`       | An ID is empty or has characters other than letters, digits and hyphens. No request was sent.              |
| `invalid_response` | The response does not have the expected shape. A change may have been made. Extra fields are not an error. |
| `http_error`       | The API answered with an error. The error is a `NotNoteHttpError` with `status`.                           |
| `timeout`          | The call did not finish within `timeoutMs`.                                                                |
| `network_error`    | The request could not be sent, or the connection was lost.                                                 |

`client.request()` sends any other request. It does not check the shape of the response.
