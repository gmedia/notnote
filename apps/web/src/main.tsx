import { createRoot } from 'react-dom/client';
import { createHttpApiClient } from './api.js';
import { App } from './app.js';
import { contentSaveOutbox } from './content-save-outbox.js';
import { createShellStore } from './shell-store.js';

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('Missing #root element');
}

const store = createShellStore({
  subject: 'alice',
  createApi: (subject) => createHttpApiClient({ baseUrl: '', subject }),
  onPageDeleted: (workspaceId, pageId) => contentSaveOutbox.discardPage(workspaceId, pageId),
});
void store.loadWorkspaces();
createRoot(rootElement).render(<App store={store} />);
