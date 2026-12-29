# Web shell

Selecting a page opens the TipTap page content editor.
`Save content` appends a full Yjs state update to `doc_updates`; reloading and re-selecting the page replays saved updates and restores the content.

A finished import refreshes the page tree and leaves the open page alone. A created page or workspace opens only if the user did not select anything else or edit the open page while the request ran; otherwise it only appears in the tree or the workspace list.

Closing the editor queues text that is not saved yet in an in-memory outbox, which retries failed saves. Reopening the page shows queued text at once. The browser warns before the tab closes while text is unsaved or a save is running or queued.

`Export CSV` downloads all rows of the open database with the filter and sort of the rows on screen. Spreadsheet programs run cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return as formulas, so text and column names that start like this get a leading apostrophe; numbers stay unchanged. The export loads the rows in pages, not as a snapshot: if a row is added or deleted while it runs, the file can miss rows.
