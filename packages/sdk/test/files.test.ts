import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createClient,
  NotNoteHttpError,
  type DownloadedFile,
  type FilesApi,
  type NotNoteClient,
  type PageFile,
  type SdkOptions,
  type UploadFileInput,
} from '../src/index';

const BASE_URL = 'https://notnote.example';
const TOKEN = 'stub:alice';
const MARKER = 'private-response-content';

const IDS = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  pageId: '22222222-2222-4222-8222-222222222222',
  fileId: '33333333-3333-4333-8333-333333333333',
};

const FILES_PATH = `/v1/workspaces/${IDS.workspaceId}/pages/${IDS.pageId}/files`;
const FILE_PATH = `${FILES_PATH}/${IDS.fileId}`;

const FILE: PageFile = {
  id: IDS.fileId,
  pageId: IDS.pageId,
  name: 'Laporan final.pdf',
  type: 'application/octet-stream',
  size: 5,
  sha256: 'a'.repeat(64),
  createdAt: '2026-03-01T10:00:00.000Z',
};

const BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0a]);

const WRONG_FILES: readonly unknown[] = [
  null,
  MARKER,
  [],
  { ...FILE, id: 1 },
  { ...FILE, pageId: null },
  { ...FILE, name: 5 },
  { ...FILE, type: null },
  { ...FILE, size: '5' },
  { ...FILE, size: -1 },
  { ...FILE, size: 1.5 },
  { ...FILE, sha256: 3 },
  { ...FILE, createdAt: null },
  { id: IDS.fileId, pageId: IDS.pageId, name: 'a' },
];

function answering(...answers: readonly (() => Response | Promise<Response>)[]) {
  let next = 0;
  return vi.fn<typeof fetch>(async () => {
    const answer = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (answer === undefined) {
      throw new Error('no answer was given');
    }
    return answer();
  });
}

function clientWith(fetchImpl: typeof fetch, options: Partial<SdkOptions> = {}): NotNoteClient {
  return createClient({ baseUrl: BASE_URL, token: TOKEN, fetchImpl, ...options });
}

function requestsOf(fetchImpl: ReturnType<typeof answering>): Request[] {
  return fetchImpl.mock.calls.map(([input, init]) => new Request(String(input), init));
}

async function errorOf(promise: Promise<unknown>): Promise<NotNoteError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof NotNoteError)) {
    throw new Error('expected a NotNoteError');
  }
  return error;
}

describe('files', () => {
  it('is wired on the client and typed on the public surface', () => {
    const client = clientWith(answering());
    expectTypeOf(client.files).toEqualTypeOf<FilesApi>();
    expectTypeOf<PageFile['size']>().toEqualTypeOf<number>();
    expectTypeOf<UploadFileInput['body']>().toEqualTypeOf<Blob | Uint8Array>();
    expectTypeOf<DownloadedFile['bytes']>().toEqualTypeOf<Uint8Array>();
    expect(typeof client.files.upload).toBe('function');
    expect(typeof client.files.details).toBe('function');
    expect(typeof client.files.download).toBe('function');
    expect(typeof client.files.delete).toBe('function');
  });

  describe('upload', () => {
    it('sends raw bytes to POST .../files with name query param and exact API headers', async () => {
      const name = 'Laporan & foto 100% + "final" 日本語.png';
      const fetchImpl = answering(
        () => new Response(JSON.stringify({ ...FILE, name, extra: 'kept' }), { status: 201 }),
      );
      const { files } = clientWith(fetchImpl);

      const result = await files.upload(IDS.workspaceId, IDS.pageId, {
        body: BYTES,
        name,
      });

      expect(result).toEqual({ ...FILE, name, extra: 'kept' });
      const requests = requestsOf(fetchImpl);
      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (!request) throw new Error('expected one request');
      expect(request.method).toBe('POST');
      const url = new URL(request.url);
      expect(url.origin).toBe(BASE_URL);
      expect(url.pathname).toBe(FILES_PATH);
      // file-routes.ts uploadFile reads searchParams.get('name'); it has no file-name header.
      expect(request.headers.get('x-file-name')).toBeNull();
      expect(url.searchParams.get('name')).toBe(name);
      expect(url.searchParams.size).toBe(1);
      expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(request.headers.get('content-type')).toBe('application/octet-stream');
      expect(request.headers.get('content-type')).not.toContain('multipart');
      // Only accept, authorization and content-type: no custom header that fails CORS preflight,
      // and no manual Content-Length (fetch sets it from the byte length).
      expect([...request.headers.keys()].sort()).toEqual([
        'accept',
        'authorization',
        'content-type',
      ]);
      expect(request.headers.get('content-length')).toBeNull();
      const sent = new Uint8Array(await request.arrayBuffer());
      expect(sent).toEqual(BYTES);
    });

    it('sends a Blob body with its type and name query, defaulting to application/octet-stream', async () => {
      const fetchImpl = answering(
        () => Response.json(FILE, { status: 201 }),
        () => Response.json(FILE, { status: 201 }),
      );
      const { files } = clientWith(fetchImpl);
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      await files.upload(IDS.workspaceId, IDS.pageId, {
        body: new Blob([png], { type: 'image/png' }),
        name: 'pic.png',
      });
      await files.upload(IDS.workspaceId, IDS.pageId, {
        body: new Blob([png]),
        name: 'foto liburan 1.png',
      });

      const requests = requestsOf(fetchImpl);
      const first = requests[0];
      const second = requests[1];
      if (!first || !second) throw new Error('expected two requests');
      expect(new URL(first.url).searchParams.get('name')).toBe('pic.png');
      expect(new URL(second.url).searchParams.get('name')).toBe('foto liburan 1.png');
      expect(first.headers.get('x-file-name')).toBeNull();
      expect(second.headers.get('x-file-name')).toBeNull();
      expect([...first.headers.keys()].sort()).toEqual(['accept', 'authorization', 'content-type']);
      expect([...second.headers.keys()].sort()).toEqual([
        'accept',
        'authorization',
        'content-type',
      ]);
      expect(first.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await first.arrayBuffer())).toEqual(png);
      expect(second.headers.get('content-type')).toBe('application/octet-stream');
      expect(new Uint8Array(await second.arrayBuffer())).toEqual(png);
    });

    it('sends control characters and lone surrogates only in ?name= with no custom headers', async () => {
      const fetchImpl = answering(
        () => Response.json(FILE, { status: 201 }),
        () => Response.json(FILE, { status: 201 }),
      );
      const { files } = clientWith(fetchImpl);
      const awkward = 'line1\r\nline2 "café" 日本語.txt';
      const lone = 'bad-\uD800-name.txt';

      await files.upload(IDS.workspaceId, IDS.pageId, { body: BYTES, name: awkward });
      await files.upload(IDS.workspaceId, IDS.pageId, { body: BYTES, name: lone });

      const [first, second] = requestsOf(fetchImpl);
      if (!first || !second) throw new Error('expected two requests');
      expect(first.headers.get('x-file-name')).toBeNull();
      expect(first.headers.get('content-disposition')).toBeNull();
      expect(second.headers.get('x-file-name')).toBeNull();
      expect([...first.headers.keys()].sort()).toEqual(['accept', 'authorization', 'content-type']);
      expect([...second.headers.keys()].sort()).toEqual([
        'accept',
        'authorization',
        'content-type',
      ]);
      expect(new URL(first.url).searchParams.get('name')).toBe(awkward);
      // URLSearchParams applies USVString conversion (lone surrogate -> U+FFFD) on ?name=.
      expect(new URL(second.url).searchParams.get('name')).toBe('bad-\uFFFD-name.txt');
    });

    it('sends only the bytes of a Uint8Array subarray view with a non-zero byteOffset', async () => {
      const fetchImpl = answering(() => Response.json(FILE, { status: 201 }));
      const backing = new Uint8Array(BYTES.length + 4);
      backing.set([0xde, 0xad], 0);
      backing.set(BYTES, 2);
      backing.set([0xbe, 0xef], BYTES.length + 2);
      const view = backing.subarray(2, 2 + BYTES.length);

      await clientWith(fetchImpl).files.upload(IDS.workspaceId, IDS.pageId, {
        body: view,
        name: 'slice.bin',
      });

      const requests = requestsOf(fetchImpl);
      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (!request) throw new Error('expected one request');
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(BYTES);
    });

    it('never retries uploads on 500, 503 or network failure even when maxRetries is set', async () => {
      vi.useFakeTimers();
      try {
        const serverError = answering(
          () => new Response('{"error":{"code":"internal_error"}}', { status: 500 }),
        );
        const lost = vi.fn<typeof fetch>(async () => {
          throw new TypeError('connection lost');
        });
        const unavailable = answering(
          () => new Response('{"error":{"code":"storage_unavailable"}}', { status: 503 }),
        );
        const opts = { maxRetries: 5, timeoutMs: 10_000 };
        for (const fetchImpl of [serverError, unavailable, lost]) {
          const { files } = clientWith(fetchImpl, { maxRetries: 3 });
          const promise = files.upload(
            IDS.workspaceId,
            IDS.pageId,
            { body: BYTES, name: 'a.bin' },
            opts,
          );
          const outcome = errorOf(promise);
          await vi.advanceTimersByTimeAsync(30_000);
          const error = await outcome;
          expect(['http_error', 'network_error']).toContain(error.code);
          expect(fetchImpl).toHaveBeenCalledTimes(1);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps API error codes readable on error.cause', async () => {
      const fetchImpl = answering(
        () =>
          new Response('{"error":{"code":"file_too_large","message":"too big"}}', {
            status: 413,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const { files } = clientWith(fetchImpl, { maxRetries: 3 });
      const error = await errorOf(
        files.upload(IDS.workspaceId, IDS.pageId, { body: BYTES, name: 'big' }),
      );
      expect(error).toBeInstanceOf(NotNoteHttpError);
      expect(error).toMatchObject({ code: 'http_error', status: 413 });
      if (!(error instanceof NotNoteHttpError)) throw new Error('expected NotNoteHttpError');
      const body: unknown = await error.cause.json();
      expect(body).toEqual({ error: { code: 'file_too_large', message: 'too big' } });
    });

    it('refuses wrong response shapes without quoting the response or keeping cause', async () => {
      for (const wrong of WRONG_FILES) {
        const fetchImpl = answering(() => Response.json(wrong, { status: 201 }));
        const error = await errorOf(
          clientWith(fetchImpl).files.upload(IDS.workspaceId, IDS.pageId, {
            body: BYTES,
            name: 'a',
          }),
        );
        expect(error.code).toBe('invalid_response');
        expect(error.message).toContain('files.upload');
        expect(error.message).not.toContain(MARKER);
        expect('cause' in error).toBe(false);
      }
      const nonJson = await errorOf(
        clientWith(answering(() => new Response(MARKER, { status: 201 }))).files.upload(
          IDS.workspaceId,
          IDS.pageId,
          { body: BYTES, name: 'a' },
        ),
      );
      expect(nonJson.code).toBe('invalid_response');
      expect(nonJson.message).not.toContain(MARKER);
      expect('cause' in nonJson).toBe(false);
    });

    it('refuses invalid upload inputs before any request', async () => {
      const fetchImpl = answering(() => Response.json(FILE, { status: 201 }));
      const { files } = clientWith(fetchImpl);
      const badInputs: readonly unknown[] = [
        { body: BYTES, name: 1 },
        { body: 'not bytes', name: 'a' },
        { body: null, name: 'a' },
        null,
      ];
      for (const input of badInputs) {
        const error = await errorOf(
          Reflect.apply(files.upload, files, [IDS.workspaceId, IDS.pageId, input]),
        );
        expect(error.code).toBe('invalid_input');
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe('details', () => {
    it('reads GET .../files/:fileId/details and accepts extra fields', async () => {
      const fetchImpl = answering(() => Response.json({ ...FILE, newer: true }));
      const result = await clientWith(fetchImpl).files.details(
        IDS.workspaceId,
        IDS.pageId,
        IDS.fileId,
      );
      expect(result).toEqual({ ...FILE, newer: true });
      const [request] = requestsOf(fetchImpl);
      expect(request?.method).toBe('GET');
      expect(request?.url).toBe(`${BASE_URL}${FILE_PATH}/details`);
      expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(request?.headers.get('accept')).toBe('application/json');
      expect(request ? [...request.headers.keys()].sort() : []).toEqual([
        'accept',
        'authorization',
      ]);
      expect(await request?.text()).toBe('');
    });

    it('retries transient 503 and network failures like other reads', async () => {
      vi.useFakeTimers();
      try {
        const fetchImpl = answering(
          () => new Response('{}', { status: 503 }),
          () => Response.json(FILE),
        );
        const promise = clientWith(fetchImpl).files.details(
          IDS.workspaceId,
          IDS.pageId,
          IDS.fileId,
          {
            maxRetries: 1,
          },
        );
        await vi.advanceTimersByTimeAsync(600);
        await expect(promise).resolves.toEqual(FILE);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses wrong response shapes', async () => {
      for (const wrong of WRONG_FILES) {
        const error = await errorOf(
          clientWith(answering(() => Response.json(wrong))).files.details(
            IDS.workspaceId,
            IDS.pageId,
            IDS.fileId,
          ),
        );
        expect(error.code).toBe('invalid_response');
        expect(error.message).toContain('files.details');
        expect(error.message).not.toContain(MARKER);
        expect('cause' in error).toBe(false);
      }
    });
  });

  describe('download', () => {
    function downloadResponse(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
      return new Response(bytes, { status: 200, headers });
    }

    it('downloads raw bytes untouched with content type, decoded name and etag', async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80]);
      const etag = `"${'b'.repeat(64)}"`;
      const name = 'Laporan ✅ 2026.pdf';
      const disposition = `inline; filename="__ 2026.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`;
      const fetchImpl = answering(() =>
        downloadResponse(png, {
          'content-type': 'application/pdf',
          'content-disposition': disposition,
          etag,
        }),
      );

      const result = await clientWith(fetchImpl).files.download(
        IDS.workspaceId,
        IDS.pageId,
        IDS.fileId,
      );

      expect(result.bytes).toBeInstanceOf(Uint8Array);
      expect(result.bytes).toEqual(png);
      expect(result.contentType).toBe('application/pdf');
      expect(result.name).toBe(name);
      expect(result.etag).toBe(etag);
      const [request] = requestsOf(fetchImpl);
      expect(request?.method).toBe('GET');
      expect(request?.url).toBe(`${BASE_URL}${FILE_PATH}`);
      expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(request?.headers.get('accept')).toBe('application/octet-stream');
      expect(request ? [...request.headers.keys()].sort() : []).toEqual([
        'accept',
        'authorization',
      ]);
    });

    it('falls back to plain filename, tolerates malformed filename* and null headers, and empty files', async () => {
      const bytes = new Uint8Array([1, 2, 3]);
      const fetchImpl = answering(
        () =>
          downloadResponse(bytes, {
            'content-disposition': 'attachment; filename="plain name.pdf"',
          }),
        () =>
          downloadResponse(bytes, {
            'content-disposition':
              'attachment; filename="fallback.pdf"; filename*=UTF-8\'\'%E0%A4%A',
          }),
        () => new Response(bytes, { status: 200 }),
        () => downloadResponse(new Uint8Array(0), { 'content-type': 'application/octet-stream' }),
      );
      const { files } = clientWith(fetchImpl);

      const plain = await files.download(IDS.workspaceId, IDS.pageId, IDS.fileId);
      expect(plain.name).toBe('plain name.pdf');

      const fallback = await files.download(IDS.workspaceId, IDS.pageId, IDS.fileId);
      expect(fallback.name).toBe('fallback.pdf');

      const noHeaders = await files.download(IDS.workspaceId, IDS.pageId, IDS.fileId);
      expect(noHeaders.name).toBeNull();
      expect(noHeaders.etag).toBeNull();

      const empty = await files.download(IDS.workspaceId, IDS.pageId, IDS.fileId);
      expect(empty.bytes).toBeInstanceOf(Uint8Array);
      expect(empty.bytes.byteLength).toBe(0);
    });

    it('retries transient 5xx and network failures with per-call and client maxRetries', async () => {
      vi.useFakeTimers();
      try {
        const perCall = answering(
          () => new Response('{}', { status: 502 }),
          () => new Response(new Uint8Array([7, 8]), { status: 200 }),
        );
        const p1 = clientWith(perCall).files.download(IDS.workspaceId, IDS.pageId, IDS.fileId, {
          maxRetries: 1,
        });
        await vi.advanceTimersByTimeAsync(600);
        await expect(p1).resolves.toMatchObject({ bytes: new Uint8Array([7, 8]) });
        expect(perCall).toHaveBeenCalledTimes(2);

        const viaClientDefault = answering(
          () => new Response('{}', { status: 503 }),
          () => new Response(new Uint8Array([9]), { status: 200 }),
        );
        const p2 = clientWith(viaClientDefault, { maxRetries: 1 }).files.download(
          IDS.workspaceId,
          IDS.pageId,
          IDS.fileId,
        );
        await vi.advanceTimersByTimeAsync(600);
        await expect(p2).resolves.toMatchObject({ bytes: new Uint8Array([9]) });
        expect(viaClientDefault).toHaveBeenCalledTimes(2);

        const lost = vi.fn<typeof fetch>();
        lost
          .mockRejectedValueOnce(new TypeError('socket closed'))
          .mockResolvedValueOnce(new Response(new Uint8Array([4, 5]), { status: 200 }));
        const p3 = clientWith(lost).files.download(IDS.workspaceId, IDS.pageId, IDS.fileId, {
          maxRetries: 1,
        });
        await vi.advanceTimersByTimeAsync(600);
        await expect(p3).resolves.toMatchObject({ bytes: new Uint8Array([4, 5]) });
        expect(lost).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not retry by default or on non-retried statuses, and keeps cause readable on errors', async () => {
      const unavailable = answering(() => new Response('{}', { status: 503 }));
      const defaultError = await errorOf(
        clientWith(unavailable).files.download(IDS.workspaceId, IDS.pageId, IDS.fileId),
      );
      expect(defaultError.code).toBe('http_error');
      expect(unavailable).toHaveBeenCalledTimes(1);

      const notFound = answering(
        () =>
          new Response('{"error":{"code":"file_not_found"}}', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const error = await errorOf(
        clientWith(notFound, { maxRetries: 3 }).files.download(
          IDS.workspaceId,
          IDS.pageId,
          IDS.fileId,
          { maxRetries: 3 },
        ),
      );
      expect(error).toBeInstanceOf(NotNoteHttpError);
      expect(error).toMatchObject({ status: 404 });
      if (!(error instanceof NotNoteHttpError)) throw new Error('expected NotNoteHttpError');
      const body: unknown = await error.cause.json();
      expect(body).toEqual({ error: { code: 'file_not_found' } });
      expect(notFound).toHaveBeenCalledTimes(1);
    });

    it('tolerates case-insensitive filename*, unquoted filename and semicolons in quotes', async () => {
      const bytes = new Uint8Array([1]);
      const fetchImpl = answering(
        () =>
          downloadResponse(bytes, {
            'content-disposition': `attachment; FILENAME="ignored.pdf"; Filename*=utf-8''${encodeURIComponent('Café menu.pdf')}`,
          }),
        () => downloadResponse(bytes, { 'content-disposition': 'attachment; filename=notes.txt' }),
        () =>
          downloadResponse(bytes, {
            'content-disposition': 'attachment; filename="semi;colon report.pdf"',
          }),
        () =>
          downloadResponse(bytes, {
            'content-disposition':
              "attachment; filename=plain-fallback.txt; filename*=UTF-8''%E0%A4%A",
          }),
        () => downloadResponse(bytes, { 'content-disposition': 'attachment' }),
      );
      const { files } = clientWith(fetchImpl);
      const names = [];
      for (let index = 0; index < 5; index += 1) {
        names.push((await files.download(IDS.workspaceId, IDS.pageId, IDS.fileId)).name);
      }
      expect(names).toEqual([
        'Café menu.pdf',
        'notes.txt',
        'semi;colon report.pdf',
        'plain-fallback.txt',
        null,
      ]);
    });

    it('decodes language-tagged filename*, unescapes quoted strings and falls back safely', async () => {
      const bytes = new Uint8Array([1]);
      const fetchImpl = answering(
        () =>
          downloadResponse(bytes, {
            'content-disposition': `attachment; filename="fallback.pdf"; filename*=UTF-8'en'${encodeURIComponent('レポート 2026.pdf')}`,
          }),
        () =>
          downloadResponse(bytes, {
            'content-disposition': `attachment; filename="fallback.pdf"; Filename*=Utf-8'id'${encodeURIComponent('Laporan café.pdf')}`,
          }),
        () =>
          downloadResponse(bytes, {
            'content-disposition':
              'attachment; filename="latin.pdf"; filename*=ISO-8859-1\'\'caf%E9.pdf',
          }),
        () =>
          downloadResponse(bytes, { 'content-disposition': 'attachment; filename="a\\";b.txt"' }),
        () =>
          downloadResponse(bytes, {
            'content-disposition': 'attachment; filename="back\\\\slash.txt"',
          }),
        () =>
          downloadResponse(bytes, {
            'content-disposition': 'attachment; filename="plain-fallback.txt"; filename*=UTF-8\'\'',
          }),
      );
      const { files } = clientWith(fetchImpl);
      const names = [];
      for (let index = 0; index < 6; index += 1) {
        names.push((await files.download(IDS.workspaceId, IDS.pageId, IDS.fileId)).name);
      }
      expect(names).toEqual([
        'レポート 2026.pdf',
        'Laporan café.pdf',
        'latin.pdf',
        'a";b.txt',
        'back\\slash.txt',
        'plain-fallback.txt',
      ]);
    });

    it('retries a failed binary body stream read and surfaces network_error when not retried', async () => {
      const brokenStreamResponse = () => {
        let pulls = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(new Uint8Array([1, 2]));
              } else {
                controller.error(new Error('socket reset mid-body'));
              }
            },
          }),
          { status: 200 },
        );
      };

      vi.useFakeTimers();
      try {
        const flaky = answering(brokenStreamResponse, () =>
          downloadResponse(new Uint8Array([9, 8, 7]), {
            'content-disposition': 'attachment; filename="ok.bin"',
          }),
        );
        const promise = clientWith(flaky).files.download(IDS.workspaceId, IDS.pageId, IDS.fileId, {
          maxRetries: 1,
        });
        await vi.advanceTimersByTimeAsync(600);
        await expect(promise).resolves.toMatchObject({ bytes: new Uint8Array([9, 8, 7]) });
        expect(flaky).toHaveBeenCalledTimes(2);

        const noRetryFetch = answering(brokenStreamResponse);
        const noRetryOutcome = errorOf(
          clientWith(noRetryFetch).files.download(IDS.workspaceId, IDS.pageId, IDS.fileId),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await noRetryOutcome).code).toBe('network_error');
        expect(noRetryFetch).toHaveBeenCalledTimes(1);

        const exhaustedFetch = answering(brokenStreamResponse);
        const exhaustedOutcome = errorOf(
          clientWith(exhaustedFetch, { maxRetries: 2 }).files.download(
            IDS.workspaceId,
            IDS.pageId,
            IDS.fileId,
          ),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await exhaustedOutcome).code).toBe('network_error');
        expect(exhaustedFetch).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('refuses non-200 successful statuses with invalid_response without cause', async () => {
      const fetchImpl = answering(() => new Response(null, { status: 204 }));
      const error = await errorOf(
        clientWith(fetchImpl).files.download(IDS.workspaceId, IDS.pageId, IDS.fileId),
      );
      expect(error.code).toBe('invalid_response');
      expect(error.message).toContain('files.download');
      expect('cause' in error).toBe(false);
    });
  });

  describe('delete', () => {
    it('sends DELETE .../files/:fileId and resolves to undefined on 204', async () => {
      const fetchImpl = answering(() => new Response(null, { status: 204 }));
      const result = await clientWith(fetchImpl).files.delete(
        IDS.workspaceId,
        IDS.pageId,
        IDS.fileId,
      );
      expect(result).toBeUndefined();
      const [request] = requestsOf(fetchImpl);
      expect(request?.method).toBe('DELETE');
      expect(request?.url).toBe(`${BASE_URL}${FILE_PATH}`);
      expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(request?.headers.get('accept')).toBe('application/json');
      expect(request ? [...request.headers.keys()].sort() : []).toEqual([
        'accept',
        'authorization',
      ]);
    });

    it('never retries delete on 500, 503 or network failure even with maxRetries', async () => {
      vi.useFakeTimers();
      try {
        const opts = { maxRetries: 4, timeoutMs: 10_000 };
        const failed500 = answering(() => new Response('{}', { status: 500 }));
        const p500 = errorOf(
          clientWith(failed500, { maxRetries: 4 }).files.delete(
            IDS.workspaceId,
            IDS.pageId,
            IDS.fileId,
            opts,
          ),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await p500).code).toBe('http_error');
        expect(failed500).toHaveBeenCalledTimes(1);

        const failed503 = answering(() => new Response('{}', { status: 503 }));
        const p503 = errorOf(
          clientWith(failed503, { maxRetries: 4 }).files.delete(
            IDS.workspaceId,
            IDS.pageId,
            IDS.fileId,
            opts,
          ),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await p503).code).toBe('http_error');
        expect(failed503).toHaveBeenCalledTimes(1);

        const lost = vi.fn<typeof fetch>(async () => {
          throw new TypeError('socket closed before response');
        });
        const pNet = errorOf(
          clientWith(lost, { maxRetries: 4 }).files.delete(
            IDS.workspaceId,
            IDS.pageId,
            IDS.fileId,
            opts,
          ),
        );
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await pNet).code).toBe('network_error');
        expect(lost).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never retries delete on 404 and keeps API error codes readable', async () => {
      const fetchImpl = answering(
        () =>
          new Response('{"error":{"code":"file_not_found"}}', {
            status: 404,
            headers: { 'content-type': 'application/json' },
          }),
      );
      const { files } = clientWith(fetchImpl, { maxRetries: 4 });
      const opts = { maxRetries: 4, timeoutMs: 10_000 };
      const error = await errorOf(files.delete(IDS.workspaceId, IDS.pageId, IDS.fileId, opts));
      expect(error).toMatchObject({ code: 'http_error', status: 404 });
      if (!(error instanceof NotNoteHttpError)) throw new Error('expected NotNoteHttpError');
      expect(await error.cause.json()).toEqual({ error: { code: 'file_not_found' } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('refuses wrong response shapes for delete without quoting body or keeping cause', async () => {
      const wrongBodies: readonly unknown[] = [{ ok: true }, null, MARKER, ['deleted'], 1];
      for (const body of wrongBodies) {
        const fetchImpl = answering(() => Response.json(body, { status: 200 }));
        const error = await errorOf(
          clientWith(fetchImpl, { maxRetries: 3 }).files.delete(
            IDS.workspaceId,
            IDS.pageId,
            IDS.fileId,
          ),
        );
        expect(error.code).toBe('invalid_response');
        expect(error.message).toContain('files.delete');
        expect(error.message).not.toContain(MARKER);
        expect('cause' in error).toBe(false);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      }
      const nonJson = answering(() => new Response(MARKER, { status: 200 }));
      const nonJsonError = await errorOf(
        clientWith(nonJson).files.delete(IDS.workspaceId, IDS.pageId, IDS.fileId),
      );
      expect(nonJsonError.code).toBe('invalid_response');
      expect(nonJsonError.message).toContain('files.delete');
      expect(nonJsonError.message).not.toContain(MARKER);
      expect('cause' in nonJsonError).toBe(false);
      expect(nonJson).toHaveBeenCalledTimes(1);
    });
  });

  describe('ID checks, signal and timeout', () => {
    const badIds = ['', '..', '.', 'a/b', '/', '../x', 'a?b', 'a#b', '%2e%2e', 'a\\b', 'a\n'];

    it('refuses bad workspaceId, pageId and fileId on every method that takes it', async () => {
      const withFile: readonly ((client: NotNoteClient, ids: typeof IDS) => Promise<unknown>)[] = [
        (client, ids) =>
          client.files.upload(ids.workspaceId, ids.pageId, { body: BYTES, name: 'a' }),
        (client, ids) => client.files.details(ids.workspaceId, ids.pageId, ids.fileId),
        (client, ids) => client.files.download(ids.workspaceId, ids.pageId, ids.fileId),
        (client, ids) => client.files.delete(ids.workspaceId, ids.pageId, ids.fileId),
      ];
      for (const field of ['workspaceId', 'pageId', 'fileId'] as const) {
        const runs = field === 'fileId' ? withFile.slice(1) : withFile;
        for (const bad of badIds) {
          for (const run of runs) {
            const fetchImpl = answering(() => Response.json(FILE));
            const error = await errorOf(run(clientWith(fetchImpl), { ...IDS, [field]: bad }));
            expect(error.code).toBe('invalid_id');
            expect(fetchImpl).not.toHaveBeenCalled();
          }
        }
      }
    });

    it('passes on caller abort reason and refuses invalid timeout before fetch', async () => {
      const reason = new NotNoteError('invalid_response', 'caller stopped');
      const fetchImpl = answering(() => Response.json(FILE));
      const { files } = clientWith(fetchImpl);
      for (const signal of [AbortSignal.abort(reason)]) {
        await expect(
          files.upload(IDS.workspaceId, IDS.pageId, { body: BYTES, name: 'a' }, { signal }),
        ).rejects.toBe(reason);
        await expect(
          files.details(IDS.workspaceId, IDS.pageId, IDS.fileId, { signal }),
        ).rejects.toBe(reason);
        await expect(
          files.download(IDS.workspaceId, IDS.pageId, IDS.fileId, { signal }),
        ).rejects.toBe(reason);
        await expect(
          files.delete(IDS.workspaceId, IDS.pageId, IDS.fileId, { signal }),
        ).rejects.toBe(reason);
      }
      for (const promise of [
        files.upload(IDS.workspaceId, IDS.pageId, { body: BYTES, name: 'a' }, { timeoutMs: 0 }),
        files.details(IDS.workspaceId, IDS.pageId, IDS.fileId, { timeoutMs: 0 }),
        files.download(IDS.workspaceId, IDS.pageId, IDS.fileId, { timeoutMs: 0 }),
        files.delete(IDS.workspaceId, IDS.pageId, IDS.fileId, { timeoutMs: 0 }),
      ]) {
        expect((await errorOf(promise)).code).toBe('invalid_timeout');
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
