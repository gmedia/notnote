export function buildCollabUrl(
  baseUrl: string,
  params: { readonly workspaceId: string; readonly pageId: string; readonly subject: string },
): string {
  const base = baseUrl.trim();
  if (base === '') {
    throw new Error('Collab base URL must not be empty');
  }
  if (
    params.workspaceId.trim() === '' ||
    params.pageId.trim() === '' ||
    params.subject.trim() === ''
  ) {
    throw new Error('Collab workspaceId, pageId, and subject must not be empty');
  }
  return `${base}?workspaceId=${encodeURIComponent(params.workspaceId)}&pageId=${encodeURIComponent(params.pageId)}&subject=${encodeURIComponent(params.subject)}`;
}

export function resolveCollabBaseUrl(): string | undefined {
  const val: unknown = import.meta.env.VITE_COLLAB_URL;
  if (typeof val !== 'string' || val.trim() === '') return undefined;
  return val.trim();
}
