export function replaceDbUrlParam(dsId: string): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (dsId === '') url.searchParams.delete('db');
  else url.searchParams.set('db', dsId);
  window.history.replaceState(null, '', url.toString());
}
