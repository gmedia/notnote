import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { hashOf, type FakeS3 } from './fake-s3.ts';

/* The story of files over HTTP. The in-memory records and Postgres must tell the same one. */

export interface FileAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Buffer;
}

export type FileCall = (
  user: string,
  method: string,
  path: string,
  options?: { readonly body?: Buffer | string; readonly headers?: Record<string, string> },
) => Promise<FileAnswer>;

export interface FileStory {
  readonly call: FileCall;
  readonly origin: string;
  readonly fake: FakeS3;
  readonly users: { readonly owner: string; readonly member: string; readonly outsider: string };
  readonly maxBytes: number;
  /** How many records there are, also of uploads that have not ended. */
  countRecords(): Promise<number>;
  equal(actual: unknown, expected: unknown, label: string): void;
}

export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  randomBytes(100),
]);

export function createFileCall(origin: string): FileCall {
  return async (user, method, path, { body, headers = {} } = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer stub:${user}`, ...headers },
      ...(body === undefined ? {} : { body }),
    });
    const { status, headers: received } = response;
    return { status, headers: received, body: Buffer.from(await response.arrayBuffer()) };
  };
}

export const jsonOf = <T>({ body }: FileAnswer): T => JSON.parse(body.toString()) as T;

export function codeOf(answer: FileAnswer): string {
  if (answer.status < 400) return String(answer.status);
  const { error } = jsonOf<{ error: string | { code: string } }>(answer);
  return `${answer.status} ${typeof error === 'string' ? error : error.code}`;
}

export async function until(done: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Never happened: ${label}`);
}

export interface PageFixture {
  readonly ws: string;
  readonly page: string;
  readonly other: string;
  readonly filesOf: (page: string) => string;
}

/** A workspace with two pages, of which the member may do everything. */
export async function makePages({ call, users }: FileStory): Promise<PageFixture> {
  const post = async (path: string, body: object): Promise<string> =>
    jsonOf<{ id: string }>(await call(users.owner, 'POST', path, { body: JSON.stringify(body) }))
      .id;
  const ws = await post('/v1/workspaces', { name: 'Files', slug: `files-${randomUUID()}` });
  await call(users.owner, 'POST', `/v1/workspaces/${ws}/members`, {
    body: JSON.stringify({ userId: users.member }),
  });
  const page = await post(`/v1/workspaces/${ws}/pages`, { title: 'Page' });
  const other = await post(`/v1/workspaces/${ws}/pages`, { title: 'Other' });
  return { ws, page, other, filesOf: (id) => `/v1/workspaces/${ws}/pages/${id}/files` };
}

interface FileDto {
  readonly id: string;
  readonly pageId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
}

export async function runFileCases(story: FileStory): Promise<void> {
  const { call, fake, users, equal, maxBytes } = story;
  const { owner, member, outsider } = users;
  const { ws, page, other, filesOf } = await makePages(story);
  const upload = (user: string, name: string, body: Buffer | string, at = page) =>
    call(user, 'POST', `${filesOf(at)}?name=${encodeURIComponent(name)}`, { body });
  const setLevel = async (level: string): Promise<void> => {
    const path = `/v1/workspaces/${ws}/pages/${page}/grants/${member}`;
    const answer = await call(owner, 'PUT', path, { body: JSON.stringify({ level }) });
    equal(answer.status, 200, `level ${level}`);
  };

  const settings = await call(owner, 'GET', '/v1/file-settings');
  equal(jsonOf(settings), { uploads: true, maxBytes }, 'settings');

  // An image comes back as it was, and only as what its bytes say.
  const created = await upload(owner, 'kucing\u202e/ü".png', PNG);
  equal(created.status, 201, 'upload');
  const image = jsonOf<FileDto>(created);
  const { id, name, type, size, sha256, pageId } = image;
  equal(
    { name, type, size, sha256, pageId },
    { name: 'kucing__ü_.png', type: 'image/png', size: 108, sha256: hashOf(PNG), pageId: page },
    'what the server measured',
  );
  equal([...fake.objects.keys()], [`workspaces/${ws}/files/${id}`], 'key without user input');
  const path = `${filesOf(page)}/${id}`;
  const shown = await call(member, 'GET', path);
  equal(shown.status, 200, 'download');
  equal(shown.body.equals(PNG), true, 'same bytes');
  const header = (answer: FileAnswer, key: string) => answer.headers.get(key);
  const etag = `"${sha256}"`;
  equal(
    [
      'content-type',
      'content-length',
      'content-disposition',
      'x-content-type-options',
      'content-security-policy',
      'cache-control',
      'accept-ranges',
      'etag',
    ].map((key) => header(shown, key)),
    [
      'image/png',
      '108',
      `inline; filename="kucing____.png"; filename*=UTF-8''kucing__%C3%BC_.png`,
      'nosniff',
      "default-src 'none'; sandbox; frame-ancestors 'none'",
      'private, no-cache',
      'bytes',
      etag,
    ],
    'headers of an image',
  );

  const details = await call(member, 'GET', `${path}/details`);
  equal([details.status, jsonOf(details)], [200, image], 'details are the answer to the upload');
  equal(header(details, 'cache-control'), 'no-store', 'details are not kept');

  const get = (headers: Record<string, string>) => call(owner, 'GET', path, { headers });
  const known = await get({ 'if-none-match': etag });
  equal([known.status, known.body.length], [304, 0], 'not changed');
  const part = await get({ range: 'bytes=1-3' });
  equal(
    [part.status, String(part.body), header(part, 'content-range'), header(part, 'content-length')],
    [206, 'PNG', 'bytes 1-3/108', '3'],
    'range',
  );
  const end = await get({ range: 'bytes=-8', 'if-range': etag });
  equal(end.body.equals(PNG.subarray(100)), true, 'end of the file');
  const stale = await get({ range: 'bytes=1-3', 'if-range': '"old"' });
  equal([stale.status, stale.body.length], [200, 108], 'range of another version');
  const outside = await get({ range: 'bytes=108-' });
  equal(codeOf(outside), '416 range_not_satisfiable', 'outside');
  equal(header(outside, 'content-range'), 'bytes */108', 'size after a wrong range');

  // Everything else is a download, whatever the client says.
  for (const [fileName, content] of [
    ['page.html', '<script>alert(1)</script>'],
    ['drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
    ['photo.png', '<svg onload="alert(1)"/>'],
    ['paper.pdf', '%PDF-1.7'],
    ['empty.txt', ''],
  ] as const) {
    const answer = await call(owner, 'POST', `${filesOf(page)}?name=${fileName}`, {
      body: Buffer.from(content),
      headers: { 'content-type': 'image/png' },
    });
    equal(answer.status, 201, fileName);
    const file = await call(owner, 'GET', `${filesOf(page)}/${jsonOf<FileDto>(answer).id}`);
    equal(
      [header(file, 'content-type'), header(file, 'content-disposition'), String(file.body)],
      [
        'application/octet-stream',
        `attachment; filename="${fileName}"; filename*=UTF-8''${fileName}`,
        content,
      ],
      `${fileName} is a download`,
    );
  }

  // The limit counts for one file, and is exact.
  equal((await upload(owner, 'full', randomBytes(maxBytes))).status, 201, 'at the limit');
  const before = [await story.countRecords(), fake.objects.size];
  const tooLarge = await upload(owner, 'more', randomBytes(maxBytes + 1));
  equal(codeOf(tooLarge), '413 file_too_large', 'above the limit');
  const stream = httpRequest(`${story.origin}${filesOf(page)}?name=x`, {
    method: 'POST',
    headers: { authorization: `Bearer stub:${owner}`, 'transfer-encoding': 'chunked' },
  });
  stream.end('content');
  const [unknownLength] = (await once(stream, 'response')) as [{ statusCode?: number }];
  equal(unknownLength.statusCode, 411, 'without a length');

  // An upload that breaks off, and a storage that fails, leave nothing.
  const broken = httpRequest(`${story.origin}${filesOf(page)}?name=x`, {
    method: 'POST',
    headers: { authorization: `Bearer stub:${owner}`, 'content-length': '1000' },
  });
  broken.on('error', () => undefined);
  broken.write('only a part');
  const [records = 0] = before;
  await until(async () => (await story.countRecords()) === records + 1, 'the upload has begun');
  broken.destroy();
  await until(async () => (await story.countRecords()) === records, 'the upload is forgotten');
  fake.onRequest = (method) => (method === 'PUT' ? 500 : undefined);
  const refused = await upload(owner, 'x', randomBytes(maxBytes));
  equal(codeOf(refused), '503 storage_unavailable', 'failing storage');
  equal(refused.body.includes('a detail'), false, 'no detail of the storage');
  fake.onRequest = () => undefined;
  equal([await story.countRecords(), fake.objects.size], before, 'nothing is left');

  // The page decides. Who may not see it cannot tell a file from one that does not exist.
  const missing = await call(owner, 'GET', `${filesOf(page)}/${randomUUID()}`);
  equal(codeOf(missing), '404 file_not_found', 'unknown file');
  const looksMissing = async (user: string, method: string, at: string, label: string) => {
    const answer = await call(user, method, at);
    equal([answer.status, String(answer.body)], [404, String(missing.body)], label);
  };
  await looksMissing(owner, 'GET', `${filesOf(other)}/${id}`, 'through another page');
  await looksMissing(owner, 'DELETE', `${filesOf(other)}/${id}`, 'delete through another page');
  await looksMissing(outsider, 'GET', path, 'not a member');
  await looksMissing(outsider, 'GET', `${path}/details`, 'details for a stranger');
  await looksMissing(owner, 'GET', `${filesOf(other)}/${id}/details`, 'details by another page');
  await setLevel('read');
  equal((await call(member, 'GET', path)).status, 200, 'reader reads');
  equal(codeOf(await upload(member, 'x', 'x')), '403 forbidden', 'reader uploads');
  equal(codeOf(await call(member, 'DELETE', path)), '403 forbidden', 'reader deletes');
  await setLevel('none');
  await looksMissing(member, 'GET', path, 'denied');
  await looksMissing(member, 'GET', `${path}/details`, 'details when denied');
  await looksMissing(member, 'DELETE', path, 'delete when denied');
  equal(
    codeOf(await call(member, 'GET', path, { headers: { 'if-none-match': etag } })),
    '404 file_not_found',
    'a copy in the cache does not help',
  );
  equal(codeOf(await upload(member, 'x', 'x')), '404 page_not_found', 'upload when denied');
  equal(
    codeOf(await upload(outsider, 'x', 'x')),
    '404 workspace_not_found',
    'upload of a stranger',
  );

  // Copied into another page by somebody who may read it, it is a new file with its own access.
  const copy = jsonOf<FileDto>(await upload(owner, name, shown.body, other));
  equal((await call(member, 'GET', `${filesOf(other)}/${copy.id}`)).status, 200, 'the copy');
  await looksMissing(member, 'GET', path, 'the original stays closed');

  await call(owner, 'POST', `/v1/pages/${page}/trash`);
  await looksMissing(owner, 'GET', path, 'in the trash');
  await looksMissing(owner, 'GET', `${path}/details`, 'details in the trash');
  equal(codeOf(await upload(owner, 'x', 'x')), '404 page_not_found', 'upload to the trash');
  await call(owner, 'POST', `/v1/pages/${page}/restore`);
  equal((await call(owner, 'GET', path)).status, 200, 'back from the trash');

  equal((await call(owner, 'DELETE', path)).status, 204, 'delete');
  await looksMissing(owner, 'GET', path, 'deleted');
  await looksMissing(owner, 'DELETE', path, 'deleted twice');

  for (const [method, at, code] of [
    ['GET', `/v1/workspaces/x/pages/${page}/files/${id}`, '400 invalid_workspace_id'],
    ['GET', `/v1/workspaces/${ws}/pages/x/files/${id}`, '400 invalid_page_id'],
    ['GET', `${filesOf(page)}/x`, '400 invalid_file_id'],
    ['GET', filesOf(page), '405 method_not_allowed'],
    ['PUT', path, '405 method_not_allowed'],
    ['DELETE', `${path}/details`, '405 method_not_allowed'],
    ['GET', `${filesOf(page)}/x/details`, '400 invalid_file_id'],
  ] as const)
    equal(codeOf(await call(owner, method, at)), code, `${method} ${at}`);
}
