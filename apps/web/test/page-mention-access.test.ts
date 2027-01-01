import { describe, expect, it, vi } from 'vitest';
import { createMentionAccessClient } from '../src/page-mention-access.js';

const options = (fetchImpl: typeof fetch) => ({
  workspaceId: 'w',
  subject: 'alice',
  fetchImpl,
});

describe('checking whether a mentioned page is readable', () => {
  it('asks the page update endpoint and accepts an ok answer', async () => {
    const fetchMock = vi.fn(async () => new Response('{"updates":[]}', { status: 200 }));
    const client = createMentionAccessClient(options(fetchMock));
    await expect(client.verifyPageAccess('page-id')).resolves.toBe('accessible');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toContain('/v1/workspaces/w/pages/page-id/updates');
    expect(String(url)).toContain('limit=1');
    expect(init?.method).toBe('GET');
  });

  it('treats an API refusal as unavailable and other failures as unknown', async () => {
    const denied = createMentionAccessClient(
      options(
        async () =>
          new Response(
            JSON.stringify({ error: { code: 'page_not_found', message: 'Page not found' } }),
            { status: 404 },
          ),
      ),
    );
    await expect(denied.verifyPageAccess('page-id')).resolves.toBe('unavailable');

    const forbidden = createMentionAccessClient(
      options(async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })),
    );
    await expect(forbidden.verifyPageAccess('page-id')).resolves.toBe('unavailable');

    const proxy = createMentionAccessClient(
      options(async () => new Response('not json', { status: 404 })),
    );
    await expect(proxy.verifyPageAccess('page-id')).resolves.toBe('unknown');

    const offline = createMentionAccessClient(
      options(async () => Promise.reject(new Error('offline'))),
    );
    await expect(offline.verifyPageAccess('page-id')).resolves.toBe('unknown');

    const broken = createMentionAccessClient(
      options(async () => new Response('failed', { status: 500 })),
    );
    await expect(broken.verifyPageAccess('page-id')).resolves.toBe('unknown');
  });
});
