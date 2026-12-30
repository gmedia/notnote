import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { NotNoteError } from '@notnote/shared';
import {
  BINARY_TYPE,
  contentDisposition,
  isImageType,
  matchesEtag,
  parseRange,
} from './file-content.js';
import {
  DEFAULT_MAX_FILE_BYTES,
  fileNotFound,
  type FileTarget,
  type PageFileDto,
  type PageFiles,
} from './page-files.js';
import type { ByteRange } from './s3-storage.js';

/** A client that sends nothing for so long is gone. */
const IDLE_LIMIT_MS = 90_000;
/** Even when a browser opens the address itself, the file can load nothing and run nothing. */
const FILE_POLICY = "default-src 'none'; sandbox; frame-ancestors 'none'";

/** Everything behind the page that the caller may not see looks the same as a file that is not there. */
const HIDDEN_CODES: ReadonlySet<string> = new Set(['workspace_not_found', 'page_not_found']);

export interface FileExchange {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly files: PageFiles | undefined;
}

async function hidingPage<T>(run: Promise<T>): Promise<T> {
  try {
    return await run;
  } catch (error) {
    if (error instanceof NotNoteError && HIDDEN_CODES.has(error.code)) throw fileNotFound();
    throw error;
  }
}

function requireFiles(files: PageFiles | undefined): PageFiles {
  if (files !== undefined) return files;
  throw new NotNoteError(
    'storage_not_configured',
    'This server has no file storage, so files cannot be uploaded or read',
  );
}

function readLength(request: IncomingMessage): number {
  const length = request.headers['content-length'];
  if (length === undefined)
    throw new NotNoteError('length_required', 'A file needs a Content-Length header');
  return Number(length);
}

/** Stopping early must not close the connection, or the client would never see the answer. */
const bodyOf = (request: IncomingMessage): AsyncIterable<Buffer> =>
  request.iterator({ destroyOnReturn: false });

/**
 * Reads what is left of a refused file. A browser shows an answer only after it has sent everything,
 * but nobody may send without an end.
 */
async function skipRest(request: IncomingMessage, limit: number): Promise<void> {
  let left = limit;
  try {
    for await (const chunk of bodyOf(request)) {
      left -= chunk.length;
      if (left < 0) return;
    }
  } catch {
    // The client is gone, and the error that is reported is the one before.
  }
}

/** Aborts when the connection ends, so that nothing goes on for a client that has left. */
function signalOf(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  response.once('close', () => controller.abort());
  return controller.signal;
}

/** Returns the new file for the answer. */
export async function uploadFile(
  { request, response, files }: FileExchange,
  target: FileTarget,
): Promise<PageFileDto> {
  request.setTimeout(IDLE_LIMIT_MS);
  try {
    const name = new URL(request.url ?? '/', 'http://localhost').searchParams.get('name') ?? '';
    return await requireFiles(files).upload(target, {
      name,
      size: readLength(request),
      body: bodyOf(request),
      signal: signalOf(response),
    });
  } catch (error) {
    await skipRest(request, files?.maxBytes ?? DEFAULT_MAX_FILE_BYTES);
    if (!request.complete) response.setHeader('connection', 'close');
    throw error;
  }
}

export async function downloadFile(
  { request, response, files: optional }: FileExchange,
  target: FileTarget,
  fileId: string,
): Promise<void> {
  const files = requireFiles(optional);
  const file = await hidingPage(files.find(target, fileId));
  const etag = `"${file.sha256}"`;
  const headers = {
    etag,
    // The browser may keep the file, but it asks every time, so a revocation counts at once.
    'cache-control': 'private, no-cache',
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
    'content-security-policy': FILE_POLICY,
    'cross-origin-resource-policy': 'same-origin',
  };
  if (matchesEtag(request.headers['if-none-match'], etag)) {
    response.writeHead(304, headers).end();
    return;
  }

  const condition = request.headers['if-range'];
  const mayCut = condition === undefined || condition === etag;
  const range = mayCut ? parseRange(request.headers.range, file.size) : undefined;
  if (range === null) {
    response.setHeader('content-range', `bytes */${file.size}`);
    throw new NotNoteError('range_not_satisfiable', 'The file has no such bytes');
  }
  const { start, end }: ByteRange = range ?? { start: 0, end: file.size - 1 };
  const isImage = isImageType(file.type);
  const body = await files.read(target, file, range, signalOf(response));
  response.writeHead(range === undefined ? 200 : 206, {
    ...headers,
    'content-type': isImage ? file.type : BINARY_TYPE,
    'content-disposition': contentDisposition(isImage ? 'inline' : 'attachment', file.name),
    'content-length': end - start + 1,
    ...(range === undefined ? {} : { 'content-range': `bytes ${start}-${end}/${file.size}` }),
  });
  await pipeline(body, response);
}

/** What the server knows about a file. The page that shows it can say something else. */
export async function fileDetails(
  { files }: Pick<FileExchange, 'files'>,
  target: FileTarget,
  fileId: string,
): Promise<PageFileDto> {
  return hidingPage(requireFiles(files).find(target, fileId));
}

export async function removeFile(
  { files }: Pick<FileExchange, 'files'>,
  target: FileTarget,
  fileId: string,
): Promise<void> {
  await hidingPage(requireFiles(files).remove(target, fileId));
}
