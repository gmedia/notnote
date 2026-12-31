import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Ends a request whose body has not arrived after `limitMs`, as `requestTimeout` of the server does:
 * with 408, and without the connection. Returns how to lift the limit.
 */
export function limitBodyTime(
  request: IncomingMessage,
  response: ServerResponse,
  limitMs: number,
): () => void {
  const { 'content-length': length = '0', 'transfer-encoding': encoding } = request.headers;
  if (length === '0' && encoding === undefined) return () => undefined;
  const timer = setTimeout(() => {
    if (request.complete) return;
    if (response.headersSent) request.destroy();
    else response.writeHead(408, { connection: 'close' }).end(() => request.destroy());
  }, limitMs);
  const lift = (): void => clearTimeout(timer);
  request.once('close', lift);
  return lift;
}
