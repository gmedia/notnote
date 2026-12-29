# Web shell

Selecting a page opens the TipTap page content editor.
`Save content` appends a full Yjs state update to `doc_updates`; reloading and re-selecting the page replays saved updates and restores the content.

A finished import refreshes the page tree and leaves the open page alone. A created page or workspace opens only if the user did not select anything else or edit the open page while the request ran; otherwise it only appears in the tree or the workspace list.

Closing the editor queues text that is not saved yet in an in-memory outbox, which retries failed saves. Reopening the page shows queued text at once. The browser warns before the tab closes while text is unsaved or a save is running or queued.
