import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/index';

const BASE_URL = 'https://notnote.example';
const WS = '11111111-1111-4111-8111-111111111111';
const PAGE = '22222222-2222-4222-8222-222222222222';
const DATABASE = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';
const USER = '55555555-5555-4555-8555-555555555555';

describe('group grant SDK helpers', () => {
  it('refuses an unknown level before sending a request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createClient({ baseUrl: BASE_URL, fetchImpl });

    await expect(
      client.pages.setGroupGrant(PAGE, GROUP, 'admin', { workspaceId: WS }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      client.databases.setGroupGrant(WS, DATABASE, GROUP, 'owner'),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts grant lists with and without groupGrants', async () => {
    const answers = [
      { grants: [{ pageId: PAGE, userId: USER, level: 'read' }] },
      {
        grants: [{ databaseId: DATABASE, userId: USER, level: 'edit' }],
        groupGrants: [{ databaseId: DATABASE, groupId: GROUP, level: 'read' }],
      },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(answers.shift()));
    const client = createClient({ baseUrl: BASE_URL, fetchImpl });

    await expect(client.pages.listGrants(PAGE, { workspaceId: WS })).resolves.toEqual({
      grants: [{ pageId: PAGE, userId: USER, level: 'read' }],
    });
    await expect(client.databases.listGrants(WS, DATABASE)).resolves.toEqual({
      grants: [{ databaseId: DATABASE, userId: USER, level: 'edit' }],
      groupGrants: [{ databaseId: DATABASE, groupId: GROUP, level: 'read' }],
    });
  });
});
