import { ApiClientError, isAccessDenied, isValidStubSubject, parseErrorMessage } from './api.js';
import type { MentionPageAvailability } from './page-mentions.js';

export interface MentionAccessClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface MentionAccessClient {
  verifyPageAccess(pageId: string): Promise<MentionPageAvailability>;
}

export function createMentionAccessClient(
  options: MentionAccessClientOptions,
): MentionAccessClient {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) {
    throw new Error('Invalid stub subject');
  }
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const base = rawBase.slice(0, baseEnd);
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const workspaceId = options.workspaceId;

  return {
    async verifyPageAccess(pageId: string): Promise<MentionPageAvailability> {
      const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/updates?afterSeq=0&limit=1&partial=true`;
      let res: Response;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer stub:${subject}`,
          },
        });
      } catch {
        return 'unknown';
      }
      if (res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return 'accessible';
      }
      if (res.status === 403 || res.status === 404) {
        const failure = await parseErrorMessage(res);
        const error = new ApiClientError(failure.message, res.status, failure.code);
        return isAccessDenied(error) ? 'unavailable' : 'unknown';
      }
      await res.body?.cancel().catch(() => undefined);
      return 'unknown';
    },
  };
}
