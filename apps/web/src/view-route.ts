export type MainView = 'page' | 'database';

/** The database panel keeps its selection in `db`, so a link with only `db` opens the database. */
export function viewFromSearch(search: string): MainView {
  const params = new URLSearchParams(search);
  const view = params.get('view');
  if (view === 'database') return 'database';
  return view === null && params.has('db') ? 'database' : 'page';
}

/** `db` stays, so that the database panel finds its selection again after it restarts. */
export function searchWithView(search: string, view: MainView): string {
  const params = new URLSearchParams(search);
  if (view === 'database') params.set('view', 'database');
  else if (params.has('db')) params.set('view', 'page');
  else params.delete('view');
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}
