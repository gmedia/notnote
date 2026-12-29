# Web shell

Selecting a page opens the TipTap page content editor.
`Save content` appends a full Yjs state update to `doc_updates`; reloading and re-selecting the page replays saved updates and restores the content.

Closing the editor queues text that is not saved yet in an in-memory outbox, which retries failed saves. Reopening the page shows queued text at once. The browser warns before the tab closes while text is unsaved or a save is running or queued.
