// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { SettingsDialog } from '../src/components/settings-dialog.js';
import { groupCandidates } from '../src/components/workspace-group-row.js';
import { WorkspaceGroupsSection } from '../src/components/workspace-groups-section.js';
import { WorkspaceMembersSection } from '../src/components/workspace-members-section.js';
import type {
  WorkspaceAdminClient,
  WorkspaceGroup,
  WorkspaceMember,
} from '../src/workspace-admin-client.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const member = (userId: string, displayName = userId): WorkspaceMember => ({
  userId,
  displayName,
  createdAt: '2026-01-01T00:00:00.000Z',
});
const ann = member('u1', 'Ann');
const bob = member('u2', 'Bob');
const design: WorkspaceGroup = {
  id: 'g1',
  name: 'Design',
  members: [{ userId: 'u1', displayName: 'Ann' }],
};

const client = {
  listMembers: vi.fn<WorkspaceAdminClient['listMembers']>(),
  addMember: vi.fn<WorkspaceAdminClient['addMember']>(),
  listGroups: vi.fn<WorkspaceAdminClient['listGroups']>(),
  createGroup: vi.fn<WorkspaceAdminClient['createGroup']>(),
  renameGroup: vi.fn<WorkspaceAdminClient['renameGroup']>(),
  deleteGroup: vi.fn<WorkspaceAdminClient['deleteGroup']>(),
  addGroupMember: vi.fn<WorkspaceAdminClient['addGroupMember']>(),
  removeGroupMember: vi.fn<WorkspaceAdminClient['removeGroupMember']>(),
};
const createClient = () => client;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  for (const method of Object.values(client)) method.mockReset();
  client.listMembers.mockResolvedValue([ann, bob]);
  client.listGroups.mockResolvedValue([design]);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function find<T extends Element>(selector: string): T {
  const found = container.querySelector<T>(selector);
  if (found === null) throw new Error(`Missing ${selector}`);
  return found;
}
const byLabel = <T extends Element>(tag: string, label: string) =>
  find<T>(`${tag}[aria-label="${label}"]`);
const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const userIds = (id: string) =>
  [...container.querySelectorAll(`[data-testid="${id}"]`)].map((row) =>
    row.getAttribute('data-user-id'),
  );

const type = (label: string, value: string) =>
  act(async () => {
    const input = byLabel<HTMLInputElement>('input', label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = (label: string) =>
  act(async () => byLabel<HTMLFormElement>('form', label).requestSubmit());
const click = (label: string) =>
  act(async () => byLabel<HTMLButtonElement>('button', label).click());

describe('markup of the settings dialog', () => {
  const settings = (workspaceId: string | null) =>
    renderToStaticMarkup(
      h(SettingsDialog, {
        isOpen: true,
        workspaceId,
        subject: 'alice',
        onSwitchUser: () => {},
        onImported: () => {},
        onClose: () => {},
      }),
    );

  it('has members and groups between the login and the import', () => {
    const html = settings('ws');
    const places = [
      'aria-label="Stub login"',
      '>Workspace members</h3>',
      'aria-label="Add workspace member"',
      'aria-label="Member user ID"',
      'data-testid="workspace-members-status" data-state="loading"',
      'aria-label="Workspace members" data-testid="workspace-members-list"',
      '>Groups</h3>',
      'aria-label="Create group"',
      'aria-label="New group name"',
      'data-testid="groups-status" data-state="loading"',
      'aria-label="Groups" data-testid="groups-list"',
      'Import from Notion',
    ].map((part) => html.indexOf(part));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('has neither without a workspace', () => {
    expect(settings(null)).not.toContain('Workspace members');
    expect(settings(null)).not.toContain('Create group');
  });
});

describe('groupCandidates', () => {
  it('leaves out who is in the group and keeps the order', () => {
    const cleo = member('u3', 'Cleo');
    expect(groupCandidates([cleo, ann, bob], design)).toEqual([cleo, bob]);
    expect(groupCandidates([ann], design)).toEqual([]);
  });
});

describe('the members section', () => {
  const show = (key = 'a', isOpen = true) =>
    act(async () =>
      root.render(
        h(WorkspaceMembersSection, {
          key,
          isOpen,
          workspaceId: key,
          subject: 'alice',
          createClient,
        }),
      ),
    );

  it('loads only while it is open', async () => {
    await show('a', false);
    expect(client.listMembers).not.toHaveBeenCalled();
    await show('a', true);
    expect(byTestId('workspace-members-status')?.dataset['state']).toBe('ready');
    expect(userIds('workspace-member-row')).toEqual(['u1', 'u2']);
    expect(byTestId('workspace-member-row')?.textContent).toBe('Annu1');
  });

  it('ignores the answer for the workspace that was open before', async () => {
    let answerOld = (_members: readonly WorkspaceMember[]) => {};
    client.listMembers.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
    await show('a');
    client.listMembers.mockResolvedValue([bob]);
    await show('b');
    await act(async () => answerOld([ann]));
    expect(userIds('workspace-member-row')).toEqual(['u2']);
  });

  it('shows a failed load and can repeat it', async () => {
    client.listMembers.mockRejectedValueOnce(new ApiClientError('Down', 500, null));
    await show();
    expect(byTestId('workspace-members-status')?.dataset['state']).toBe('error');
    expect(byTestId('members-error')?.textContent).toBe('Down');
    await act(async () => find<HTMLButtonElement>('.nn-admin-failure button').click());
    expect(byTestId('members-error')).toBeNull();
    expect(userIds('workspace-member-row')).toEqual(['u1', 'u2']);
  });

  it('asks for an ID before it sends anything', async () => {
    await show();
    await type('Member user ID', '  ');
    await submit('Add workspace member');
    expect(byTestId('member-add-error')?.textContent).toBe('Enter the ID of the user to add');
    expect(client.addMember).not.toHaveBeenCalled();
  });

  it('keeps the ID after an error and clears it after a success', async () => {
    await show();
    client.addMember.mockRejectedValueOnce(
      new ApiClientError('User not found', 404, 'user_not_found'),
    );
    await type('Member user ID', ' u3 ');
    await submit('Add workspace member');
    expect(byTestId('member-add-error')?.textContent).toBe('User not found');
    expect(byLabel<HTMLInputElement>('input', 'Member user ID').value).toBe(' u3 ');

    const cleo = member('u3', 'Cleo');
    client.addMember.mockResolvedValue({ member: cleo, added: true });
    client.listMembers.mockResolvedValue([ann, bob, cleo]);
    await submit('Add workspace member');
    expect(client.addMember).toHaveBeenLastCalledWith('u3');
    expect(byTestId('member-add-error')).toBeNull();
    expect(byTestId('member-add-notice')?.textContent).toBe('Cleo was added');
    expect(byLabel<HTMLInputElement>('input', 'Member user ID').value).toBe('');
    expect(userIds('workspace-member-row')).toEqual(['u1', 'u2', 'u3']);
  });

  it('sends one request for a double submit', async () => {
    await show();
    client.addMember.mockReturnValue(new Promise(() => {}));
    await type('Member user ID', 'u2');
    await submit('Add workspace member');
    await submit('Add workspace member');
    expect(client.addMember).toHaveBeenCalledTimes(1);
  });
});

describe('the groups section', () => {
  const show = (members: readonly WorkspaceMember[] | null = [ann, bob]) =>
    act(async () =>
      root.render(
        h(WorkspaceGroupsSection, {
          isOpen: true,
          workspaceId: 'ws',
          subject: 'alice',
          members,
          createClient,
        }),
      ),
    );

  it('keeps the name of a group that could not be created', async () => {
    await show();
    client.createGroup.mockRejectedValue(
      new ApiClientError('Group name already exists', 409, 'group_name_conflict'),
    );
    await type('New group name', 'Design');
    await submit('Create group');
    expect(byTestId('group-create-error')?.textContent).toBe('Group name already exists');
    expect(byLabel<HTMLInputElement>('input', 'New group name').value).toBe('Design');
  });

  it('offers only members who are not in the group', async () => {
    await show();
    const select = byLabel<HTMLSelectElement>('select', 'Member to add to Design');
    expect([...select.options].map(({ value, text }) => [value, text])).toEqual([
      ['', 'Choose a member'],
      ['u2', 'Bob (u2)'],
    ]);
    await act(async () => {
      select.value = 'u2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await submit('Add member to Design');
    expect(client.addGroupMember).toHaveBeenCalledWith('g1', 'u2');
  });

  it.each([
    ['nobody is left', [ann], 'Every member is in this group'],
    ['the members are not loaded', null, 'Members are not loaded'],
  ])('offers nobody when %s', async (_name, members, prompt) => {
    await show(members);
    const select = byLabel<HTMLSelectElement>('select', 'Member to add to Design');
    expect(select.disabled).toBe(true);
    expect(select.textContent).toBe(prompt);
  });

  it('keeps the new name when renaming fails, and closes the form when it works', async () => {
    await show();
    await click('Rename Design');
    client.renameGroup.mockRejectedValueOnce(new ApiClientError('Taken', 409, null));
    await type('New name for Design', 'Research');
    await submit('Rename Design');
    expect(byTestId('group-row-error')?.textContent).toBe('Taken');
    expect(byLabel<HTMLInputElement>('input', 'New name for Design').value).toBe('Research');

    client.listGroups.mockResolvedValue([{ ...design, name: 'Research' }]);
    await submit('Rename Design');
    expect(byTestId('group-name')?.textContent).toBe('Research');
    expect(container.querySelector('input[aria-label^="New name for"]')).toBeNull();
  });

  it('shows the error of a member who could not be removed', async () => {
    await show();
    client.removeGroupMember.mockRejectedValue(new ApiClientError('x', 403, 'forbidden'));
    await click('Remove u1 from Design');
    expect(client.removeGroupMember).toHaveBeenCalledWith('g1', 'u1');
    expect(byTestId('group-row-error')?.textContent).toContain('Your own access is restricted');
    expect(userIds('group-member')).toEqual(['u1']);
  });

  it('asks before it deletes a group, which then stays gone', async () => {
    await show();
    await click('Delete Design');
    expect(client.deleteGroup).not.toHaveBeenCalled();
    client.listGroups.mockRejectedValue(new ApiClientError('Down', 500, null));
    await click('Confirm delete Design');
    expect(client.deleteGroup).toHaveBeenCalledWith('g1');
    expect(byTestId('group-row')).toBeNull();
    expect(byTestId('groups-error')?.textContent).toBe('Down');
  });
});
