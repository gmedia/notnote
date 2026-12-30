import type { FeatureCall, FeatureUsers } from './page-feature-cases.ts';

export interface CommentUsers extends FeatureUsers {
  /** A second member, so that one person can take part without being mentioned. */
  readonly third: string;
}
type Same = (actual: unknown, expected: unknown, label: string) => void;
type Person = { readonly userId: string; readonly displayName: string | null };
export type CommentJson = {
  readonly id: string;
  readonly author: Person | null;
  readonly parts: readonly { readonly type: string; readonly text?: string }[];
  readonly createdAt: string;
  readonly editedAt: string | null;
  readonly deleted: boolean;
};
export type ThreadJson = {
  readonly id: string;
  readonly pageId: string;
  readonly anchor: { readonly id: string; readonly quote: string } | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedBy: Person | null;
  readonly commentCount: number;
  readonly comments: readonly CommentJson[];
};
export type ThreadsJson = {
  readonly threads: readonly ThreadJson[];
  readonly nextCursor: string | null;
};
export type EntryJson = {
  readonly id: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly readAt: string | null;
  readonly page: { readonly id: string; readonly title: string; readonly icon: string | null };
  readonly threadId: string;
  readonly comment: CommentJson;
};
export type InboxJson = {
  readonly entries: readonly EntryJson[];
  readonly nextCursor: string | null;
};

export const text = (value: string) => ({ type: 'text', text: value });
export const mention = (userId: string) => ({ type: 'mention', userId });
const ID = '00000000-0000-4000-8000-00000000dead';

/** Values of `parts` that must be refused. */
export const INVALID_PARTS: readonly unknown[] = [
  undefined,
  null,
  'text',
  {},
  [],
  [null],
  ['text'],
  [[]],
  [{}],
  [{ type: 'text' }],
  [{ type: 'text', text: '' }],
  [{ type: 'text', text: 1 }],
  [{ type: 'text', text: ' \n\t' }],
  [{ type: 'text', text: 'a', html: '<b>a</b>' }],
  [{ type: 'text', text: 'a', userId: ID }],
  [{ type: 'html', text: 'a' }],
  [{ type: 'text', text: 'a\u0000b' }],
  [{ type: 'text', text: 'a\ud83d' }],
  [{ type: 'mention' }],
  [{ type: 'mention', userId: 'x' }],
  [{ type: 'mention', userId: ID, displayName: 'Forged' }],
  [{ type: 'text', text: 'x'.repeat(5_001) }],
  [text('x'.repeat(2_500)), text('x'.repeat(2_501))],
  Array.from({ length: 51 }, () => mention(ID)),
];
export const INVALID_ANCHORS: readonly unknown[] = [
  'a',
  [],
  {},
  { id: 'a' },
  { quote: 'a' },
  { id: '', quote: 'a' },
  { id: 'a b', quote: 'a' },
  { id: '"><b', quote: 'a' },
  { id: 'x'.repeat(65), quote: 'a' },
  { id: 1, quote: 'a' },
  { id: 'a', quote: '' },
  { id: 'a', quote: 'x'.repeat(501) },
  { id: 'a', quote: 'a\u0000' },
  { id: 'a', quote: '\udc00' },
  { id: 'a', quote: 'a', more: 1 },
];

/**
 * One story over HTTP that both stores must tell in the same way, so the unit and the Postgres
 * integration test share it. All users except `outsider` belong to the workspace.
 */
export async function runCommentCases(
  call: FeatureCall,
  { owner, member, third, outsider }: CommentUsers,
  same: Same,
): Promise<void> {
  const made = async (user: string, name: string): Promise<string> => {
    const slug = `${name}-${user.slice(0, 8)}`;
    const { status, json } = await call(user, 'POST', '/v1/workspaces', { name, slug });
    same(status, 201, `workspace ${name}`);
    return (json as { id: string }).id;
  };
  // Creating a workspace is what makes the other users known.
  await made(member, 'c-elsewhere');
  await made(third, 'c-third');
  const foreign = await made(outsider, 'c-foreign');
  const ws = await made(owner, 'c-comments');
  const base = `/v1/workspaces/${ws}`;
  for (const userId of [member, third])
    same((await call(owner, 'POST', `${base}/members`, { userId })).status, 201, 'member');

  /** The status, and the error code if there is one. */
  const code = async (user: string, method: string, path: string, body?: unknown) => {
    const { status, json } = await call(user, method, path, body);
    if (status < 400) return status;
    const { error } = json as { error: string | { code: string } };
    return `${status} ${typeof error === 'string' ? error : error.code}`;
  };
  const ok = async <T>(
    user: string,
    method: string,
    path: string,
    body?: unknown,
    expected = method === 'GET' ? 200 : 201,
  ): Promise<T> => {
    const { status, json } = await call(user, method, path, body);
    same([status, status < 400 ? null : json], [expected, null], `${method} ${path}`);
    return json as T;
  };
  const make = async (title: string, parentId: string | null = null): Promise<string> =>
    (await ok<{ id: string }>(owner, 'POST', `${base}/pages`, { title, parentId })).id;
  const grant = async (pageId: string, userId: string, level: string) =>
    same(
      await code(owner, 'PUT', `${base}/pages/${pageId}/grants/${userId}`, { level }),
      200,
      `grant ${level}`,
    );
  const threadsOf = (pageId: string) => `${base}/pages/${pageId}/threads`;
  const list = (user: string, pageId: string, query = '') =>
    ok<ThreadsJson>(user, 'GET', `${threadsOf(pageId)}${query}`);
  const start = (user: string, pageId: string, parts: unknown, more: object = {}) =>
    ok<ThreadJson>(user, 'POST', threadsOf(pageId), { parts, ...more });
  const reply = (user: string, thread: ThreadJson, parts: unknown) =>
    ok<CommentJson>(user, 'POST', `${threadsOf(thread.pageId)}/${thread.id}/comments`, { parts });
  const commentAt = (thread: ThreadJson, commentId: string) =>
    `${threadsOf(thread.pageId)}/${thread.id}/comments/${commentId}`;
  const inbox = async (user: string, query = '') =>
    ok<InboxJson>(user, 'GET', `${base}/inbox${query}`);
  const unread = async (user: string) =>
    (await ok<{ count: number }>(user, 'GET', `${base}/inbox/unread-count`)).count;
  const words = ({ parts }: CommentJson) => parts.map((part) => part.text ?? '@').join('');
  /** What each entry says, newest first. */
  const news = async (user: string) =>
    (await inbox(user)).entries.map(({ kind, comment }) => `${kind}: ${words(comment)}`);
  const readAll = async (user: string) =>
    same(await code(user, 'POST', `${base}/inbox/read`), 204, 'read all');
  const person = (userId: string) => ({ userId, displayName: userId });
  const first = ({ comments: [comment] }: ThreadJson): CommentJson => {
    if (comment === undefined) throw new Error('A thread always has a comment');
    return comment;
  };
  const missing = '404 page_not_found';

  // A thread on the page, and one on a piece of text.
  const page = await make('Plan');
  same(await list(owner, page), { threads: [], nextCursor: null }, 'no threads');
  const created = await start(owner, page, [text('Hello '), text('<b>all</b>')]);
  const { id, createdAt, comments, ...rest } = created;
  same(
    rest,
    { pageId: page, anchor: null, resolvedAt: null, resolvedBy: null, commentCount: 1 },
    'a new thread',
  );
  const { id: commentId, createdAt: commentedAt, ...comment } = first(created);
  same(
    comment,
    {
      author: person(owner),
      parts: [text('Hello <b>all</b>')],
      editedAt: null,
      deleted: false,
    },
    'neighboring texts are joined and stay plain text',
  );
  for (const at of [createdAt, commentedAt])
    same(new Date(at).toISOString(), at, 'ISO times with milliseconds');
  same(comments.length, 1, 'one comment');
  same(id !== commentId, true, 'thread and comment have their own IDs');
  const anchor = { id: 'mark_1-A', quote: 'x'.repeat(500) };
  const anchored = await start(member, page, [text('x'.repeat(5_000))], { anchor });
  same(anchored.anchor, anchor, 'the anchor is stored as sent');
  same((await start(owner, page, [text('No mark')], { anchor: null })).anchor, null, 'null');
  same(
    (await list(third, page)).threads.map(({ id: threadId }) => threadId).slice(0, 2),
    [created.id, anchored.id],
    'the oldest thread comes first',
  );

  // Refused input writes nothing.
  const before = await list(owner, page, '?state=all');
  const answer = `${threadsOf(page)}/${created.id}/comments`;
  for (const parts of INVALID_PARTS) {
    const label = JSON.stringify(parts)?.slice(0, 60) ?? 'no parts';
    same(await code(owner, 'POST', threadsOf(page), { parts }), '400 invalid_body', label);
    same(await code(owner, 'POST', answer, { parts }), '400 invalid_body', label);
    same(
      await code(owner, 'PATCH', commentAt(created, commentId), { parts }),
      '400 invalid_body',
      label,
    );
  }
  const parts = [text('x')];
  for (const bad of INVALID_ANCHORS)
    same(
      await code(owner, 'POST', threadsOf(page), { parts, anchor: bad }),
      '400 invalid_body',
      JSON.stringify(bad).slice(0, 60),
    );
  for (const [path, body] of [
    [threadsOf(page), { parts, more: 1 }],
    [answer, { parts, anchor }],
  ] as const)
    same(await code(owner, 'POST', path, body), '400 invalid_body', 'an unknown key');
  same(await list(owner, page, '?state=all'), before, 'nothing was written');
  for (const query of [
    'state=',
    'state=closed',
    'limit=0',
    'limit=101',
    'limit=x',
    'limit=',
    'cursor=',
    'cursor=1',
    'cursor=1.x',
    'cursor=1234567890.1',
  ])
    same(await code(owner, 'GET', `${threadsOf(page)}?${query}`), '400 invalid_query', query);
  for (const query of ['limit=101', 'cursor=x', `cursor=1.x`, `cursor=${'1'.repeat(17)}.${ID}`])
    same(await code(owner, 'GET', `${base}/inbox?${query}`), '400 invalid_query', query);

  // Paths, methods and strangers.
  const someThread = `${threadsOf(page)}/${created.id}`;
  for (const [method, path, expected] of [
    ['GET', `${base}/pages/x/threads`, '400 invalid_page_id'],
    ['POST', `${threadsOf(page)}/x/resolve`, '400 invalid_thread_id'],
    ['DELETE', `${someThread}/comments/x`, '400 invalid_comment_id'],
    ['POST', `${base}/inbox/x/read`, '400 invalid_notification_id'],
    ['GET', '/v1/workspaces/x/inbox', '400 invalid_workspace_id'],
    ['DELETE', threadsOf(page), '405 method_not_allowed'],
    ['GET', `${someThread}/comments`, '405 method_not_allowed'],
    ['GET', `${someThread}/resolve`, '405 method_not_allowed'],
    ['POST', `${base}/inbox`, '405 method_not_allowed'],
    ['GET', threadsOf(ID), missing],
    ['POST', `${threadsOf(page)}/${ID}/resolve`, '404 thread_not_found'],
    ['DELETE', `${someThread}/comments/${ID}`, '404 comment_not_found'],
    // The parts of a path must belong together.
    ['DELETE', `${threadsOf(page)}/${anchored.id}/comments/${commentId}`, '404 comment_not_found'],
    ['POST', `${base}/inbox/${ID}/read`, '404 notification_not_found'],
  ] as const)
    same(await code(owner, method, path), expected, `${method} ${path}`);
  same(await code(owner, 'POST', threadsOf(page)), '400 invalid_json', 'no body');
  const other = await make('Other');
  same(
    await code(owner, 'POST', `${threadsOf(other)}/${created.id}/comments`, { parts }),
    '404 thread_not_found',
    'a thread of another page',
  );
  same(
    await code(outsider, 'GET', `/v1/workspaces/${foreign}/pages/${page}/threads`),
    missing,
    'a page of another workspace',
  );

  /** Every route about one thread, with the answer for somebody who may comment. */
  const routesOf = (thread: ThreadJson) => {
    const at = `${threadsOf(thread.pageId)}/${thread.id}`;
    return [
      ['GET', threadsOf(thread.pageId)],
      ['POST', threadsOf(thread.pageId), { parts }],
      ['POST', `${at}/comments`, { parts }],
      ['PATCH', `${at}/comments/${first(thread).id}`, { parts }],
      ['DELETE', `${at}/comments/${first(thread).id}`],
      ['POST', `${at}/resolve`],
      ['POST', `${at}/reopen`],
    ] as const;
  };
  for (const [method, path, body] of routesOf(created))
    same(await code(outsider, method, path, body), '404 workspace_not_found', `${method} ${path}`);
  for (const [method, path] of [
    ['GET', 'inbox'],
    ['GET', 'inbox/unread-count'],
    ['POST', 'inbox/read'],
    ['POST', `inbox/${ID}/read`],
  ] as const)
    same(await code(outsider, method, `${base}/${path}`), '404 workspace_not_found', path);

  // Reading needs `read`, writing needs `comment`.
  const levels = await make('Levels');
  const own = await start(member, levels, [text('Mine')]);
  await grant(levels, member, 'none');
  for (const [method, path, body] of routesOf(own))
    same(await code(member, method, path, body), missing, `none: ${method} ${path}`);
  await grant(levels, member, 'read');
  for (const [method, path, body] of routesOf(own))
    same(
      await code(member, method, path, body),
      method === 'GET' ? 200 : '403 forbidden',
      `read: ${method} ${path}`,
    );
  await grant(levels, member, 'comment');
  const theirs = await start(owner, levels, [text('Yours')]);
  const ownersComment = commentAt(theirs, first(theirs).id);
  same(await code(member, 'PATCH', ownersComment, { parts }), '403 forbidden', 'edit another');
  same(await code(member, 'DELETE', ownersComment), '403 forbidden', 'delete another');
  await grant(levels, member, 'edit');
  same(await code(member, 'DELETE', ownersComment), '403 forbidden', '`edit` is not enough');
  await grant(levels, member, 'comment');
  same(await code(owner, 'PATCH', commentAt(own, first(own).id), { parts }), '403 forbidden', 'x');
  const edited = await ok<CommentJson>(
    member,
    'PATCH',
    commentAt(own, first(own).id),
    { parts: [text('Mine, edited')] },
    200,
  );
  same([words(edited), edited.editedAt !== null], ['Mine, edited', true], 'an own comment');
  same(edited.createdAt, first(own).createdAt, 'the time of writing stays');
  same(await code(owner, 'DELETE', commentAt(own, first(own).id)), 204, '`manage` deletes');
  same(
    (await list(member, levels)).threads.map(({ id: threadId }) => threadId),
    [theirs.id],
    'without replies the thread is gone',
  );
  for (const [method, path, body] of routesOf(own).slice(2))
    same(await code(member, method, path, body), '404 thread_not_found', `gone: ${method}`);

  // Resolving.
  const topic = await start(member, other, [text('Topic')]);
  const at = `${threadsOf(other)}/${topic.id}`;
  type Summary = Omit<ThreadJson, 'comments'>;
  const resolved = await ok<Summary>(owner, 'POST', `${at}/resolve`, undefined, 200);
  const { comments: _, ...summary } = topic;
  same(
    { ...resolved, resolvedAt: null },
    { ...summary, resolvedBy: person(owner) },
    'the thread without its comments',
  );
  same(await ok(third, 'POST', `${at}/resolve`, undefined, 200), resolved, 'the first one counts');
  same(await code(member, 'POST', `${at}/comments`, { parts }), '409 thread_resolved', 'reply');
  const ids = async (query: string) =>
    (await list(owner, other, query)).threads.map(({ id: threadId }) => threadId);
  const openOne = await start(member, other, [text('Open')]);
  same(await ids(''), [openOne.id], 'open by default');
  same(await ids('?state=open'), [openOne.id], 'open');
  same(await ids('?state=resolved'), [topic.id], 'resolved');
  same(await ids('?state=all'), [topic.id, openOne.id], 'all');
  same(await ok(third, 'POST', `${at}/reopen`, undefined, 200), summary, 'reopened');
  same(await code(third, 'POST', `${at}/reopen`), 200, 'reopened twice');

  // Deleting with replies. Only the first comment leaves an empty place.
  const answers: CommentJson[] = [];
  for (const [user, words] of [
    [owner, 'One'],
    [member, 'Two'],
  ] as const)
    answers.push(await reply(user, topic, [text(words)]));
  const [one, two] = answers;
  if (one === undefined || two === undefined) throw new Error('Two replies expected');
  same(await code(member, 'DELETE', commentAt(topic, first(topic).id)), 204, 'the first comment');
  const readTopic = async () =>
    (await list(owner, other)).threads.find(({ id: threadId }) => threadId === topic.id);
  const withPlace = await readTopic();
  same(
    withPlace?.comments[0],
    { ...first(topic), author: null, parts: [], deleted: true },
    'an empty place without text and author',
  );
  same([withPlace?.commentCount, withPlace?.comments.length], [3, 3], 'the place counts');
  for (const method of ['PATCH', 'DELETE'])
    same(
      await code(member, method, commentAt(topic, first(topic).id), { parts }),
      '404 comment_not_found',
      `${method} of the place`,
    );
  same(await code(owner, 'DELETE', commentAt(topic, one.id)), 204, 'a reply');
  same((await readTopic())?.comments.map(words), ['', 'Two'], 'a reply leaves no place');
  same(await code(member, 'DELETE', commentAt(topic, two.id)), 204, 'the last reply');
  same(await readTopic(), undefined, 'an empty place alone does not keep the thread');

  // Paging cuts between comments, also inside of a thread.
  const long = await make('Long');
  const expected: string[] = [];
  for (let t = 0; t < 3; t += 1) {
    const thread = await start(owner, long, [text(`${t}.0`)]);
    for (let c = 1; c < 5; c += 1) await reply(owner, thread, [text(`${t}.${c}`)]);
    expected.push(...[0, 1, 2, 3, 4].map((c) => `${t}.${c}`));
  }
  for (const limit of [1, 4, 5, 15, 100]) {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? '' : `&cursor=${cursor}`;
      const part: ThreadsJson = await list(owner, long, `?limit=${limit}${query}`);
      const found = part.threads.flatMap((thread) => thread.comments.map(words));
      same(found.length <= limit && found.length > 0, true, `at most ${limit}`);
      same(
        part.threads.every((thread) => thread.commentCount === 5),
        true,
        'the count is of the whole thread',
      );
      seen.push(...found);
      cursor = part.nextCursor;
    } while (cursor !== null);
    same(seen, expected, `limit ${limit}`);
  }

  // Notifications: once per comment and person, and never for own actions.
  for (const user of [owner, member, third]) await readAll(user);
  const talk = await make('Talk');
  const thread = await start(owner, talk, [text('Hi '), mention(member), mention(owner)]);
  same(
    first(thread).parts,
    [text('Hi '), { type: 'mention', ...person(member) }, { type: 'mention', ...person(owner) }],
    'mentions come with names',
  );
  const newest = async (user: string, count: number) => (await news(user)).slice(0, count);
  same([await unread(owner), await unread(member), await unread(third)], [0, 1, 0], 'mentioned');
  same(await newest(member, 1), ['mention: Hi @@'], 'mentioned');
  await reply(member, thread, [text('Yes')]);
  same([await unread(owner), await unread(member)], [1, 1], 'a reply to the author');
  await reply(third, thread, [text('And '), mention(member), mention(member)]);
  same(
    [await unread(owner), await unread(member), await unread(third)],
    [2, 2, 0],
    'mentioned twice in a reply is one entry',
  );
  same(await newest(owner, 2), ['reply: And @@', 'reply: Yes'], 'newest first');
  same(await newest(member, 1), ['mention: And @@'], 'a mention is more than a reply');
  const [entry] = (await inbox(owner)).entries;
  const written = (await list(owner, talk)).threads[0]?.comments.at(-1);
  same(
    { ...entry, id: null, createdAt: null },
    {
      id: null,
      kind: 'reply',
      createdAt: null,
      readAt: null,
      page: { id: talk, title: 'Talk', icon: null },
      threadId: thread.id,
      comment: written,
    },
    'fields of an entry',
  );

  // An edit notifies only people it adds, and nobody a second time.
  const change = async (user: string, target: CommentJson, next: unknown) =>
    ok<CommentJson>(user, 'PATCH', commentAt(thread, target.id), { parts: next }, 200);
  const opening = first(thread);
  await change(owner, opening, [text('Hi '), mention(member), mention(third)]);
  same([await unread(member), await unread(third)], [2, 1], 'only the new person');
  await change(owner, opening, [text('Hi')]);
  await change(owner, opening, [text('Hi '), mention(member), mention(third)]);
  same([await unread(member), await unread(third)], [2, 1], 'once per comment');
  same(await newest(third, 1), ['mention: Hi @@'], 'the entry shows the text of now');

  // A mention of somebody who cannot read the page is refused before anything is written.
  await grant(talk, third, 'none');
  const quiet = await list(owner, talk);
  const counts = async () => [await unread(owner), await unread(member)];
  const countsBefore = await counts();
  for (const stranger of [third, outsider, ID]) {
    const refused = [text('Psst '), mention(member), mention(stranger)];
    for (const [method, path] of [
      ['POST', threadsOf(talk)],
      ['POST', `${threadsOf(talk)}/${thread.id}/comments`],
      ['PATCH', commentAt(thread, opening.id)],
    ] as const) {
      // Everybody who is mentioned in the comment already does not count as new.
      if (method === 'PATCH' && stranger === third) continue;
      same(
        await call(owner, method, path, { parts: refused }),
        {
          status: 400,
          json: {
            error: {
              code: 'mention_not_allowed',
              message: `Member ${stranger} cannot be mentioned here`,
            },
          },
        },
        `${method}: the same answer for everybody`,
      );
    }
  }
  same(await list(owner, talk), quiet, 'nothing was written');
  same(await counts(), countsBefore, 'nobody was notified');
  await change(owner, opening, [text('Hello '), mention(third)]);

  // Without access an entry is gone, and it comes back with the access.
  same([await unread(third), await news(third)], [0, []], 'denied');
  const hidden = (await inbox(member)).entries.find(({ threadId }) => threadId === thread.id);
  await reply(owner, thread, [text('Meanwhile')]);
  await readAll(third);
  await grant(talk, third, 'read');
  same(
    await news(third),
    ['reply: Meanwhile', 'mention: Hello @'],
    'back, with what happened in the meantime',
  );
  same(await unread(third), 2, 'and still unread');
  await grant(talk, member, 'none');
  same(
    await code(member, 'POST', `${base}/inbox/${hidden?.id}/read`),
    '404 notification_not_found',
    'a hidden entry looks like a missing one',
  );
  await grant(talk, member, 'manage');

  // Marking as read.
  const unreadBefore = await unread(member);
  for (let i = 0; i < 2; i += 1)
    same(await code(member, 'POST', `${base}/inbox/${hidden?.id}/read`), 204, 'read one');
  same(await unread(member), unreadBefore - 1, 'one less');
  same(
    await code(owner, 'POST', `${base}/inbox/${hidden?.id}/read`),
    '404 notification_not_found',
    'an entry of somebody else',
  );
  const marked = (await inbox(member)).entries.find(({ id: entryId }) => entryId === hidden?.id);
  same(marked?.readAt !== null, true, 'with the time');
  await readAll(member);
  same(await unread(member), 0, 'all read');
  same((await inbox(member)).entries.length > 1, true, 'read entries stay');

  // Pages of the inbox.
  const whole = (await inbox(member)).entries;
  const paged: EntryJson[] = [];
  let next: string | null = null;
  do {
    const query: string = next === null ? '' : `&cursor=${next}`;
    const part: InboxJson = await inbox(member, `?limit=2${query}`);
    same(part.entries.length <= 2, true, 'at most two');
    paged.push(...part.entries);
    next = part.nextCursor;
  } while (next !== null);
  same(paged, whole, 'every entry once');

  // The trash hides everything about the page, and a restore brings it back.
  const seen = [await list(owner, talk, '?state=all'), await inbox(third), await unread(third)];
  same(await code(owner, 'POST', `/v1/pages/${talk}/trash`), 204, 'trash');
  for (const user of [owner, third])
    for (const [method, path, body] of routesOf(thread))
      same(await code(user, method, path, body), missing, `trash: ${method} ${path}`);
  same([await news(third), await unread(third)], [[], 0], 'the inbox too');
  same(await code(owner, 'POST', `/v1/pages/${talk}/restore`), 200, 'restore');
  same(
    [await list(owner, talk, '?state=all'), await inbox(third), await unread(third)],
    seen,
    'everything is back',
  );

  // Entries go with their comment, and with their page.
  await reply(owner, thread, [text('More')]);
  same(await code(owner, 'DELETE', commentAt(thread, opening.id)), 204, 'the first comment');
  same(await news(third), ['reply: More', 'reply: Meanwhile'], 'no entry about an empty place');
  same(await code(owner, 'DELETE', `/v1/pages/${talk}`), 204, 'delete the page');
  same([await news(third), await unread(third)], [[], 0], 'nothing is left');
}
