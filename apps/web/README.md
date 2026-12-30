# Web shell

Selecting a page opens the TipTap page content editor.
Edits are saved without a button. With live sync the collaboration server stores them, and nothing is sent twice. Without it, or when it does not confirm, the text is appended to `doc_updates` over HTTP 1.5 seconds after the last edit, at least every 10 seconds while typing, and before the page is hidden. `Ctrl+S` or `Cmd+S` saves at once. Only one save of a page runs at a time. After a failed save the next edit repeats it first; a refused save is only repeated when the user asks. The top bar shows `Saving...`, `Saved`, `Offline - changes are kept in this tab`, or the error with `Retry`.

A wide screen has no fixed formatting toolbar: the toolbar over selected text, the slash menu, the block handle, Markdown while typing and the key combinations replace it. A narrow screen shows a compact toolbar above the keyboard while the text has the focus. Undo and redo are in the page menu. Database rows are not listed in the page tree; search and links open them.

A finished import refreshes the page tree and leaves the open page alone. A created page or workspace opens only if the user did not select anything else or edit the open page while the request ran; otherwise it only appears in the tree or the workspace list.

Closing the editor queues text that is not saved yet in an in-memory outbox, which retries failed saves. Reopening the page shows queued text at once. The browser warns before the tab closes while text is unsaved or a save is running or queued.

`Apply view` puts a saved view into the filter and sort controls when they can show it. The server applies every other view, for example one with two filters: a status line then lists its filters and sorts, and the controls stay disabled until `Clear view`.

`More filters and sorts` holds up to 20 filters, which must all match, and up to 5 sorts, the first one being the most significant. `Apply` sends all lines together; `Clear` returns to the plain table. While lines are active, the single filter and sort are disabled, and loading more rows, reloads and the export use the lines. A view that only the server can apply is also opened here if the table knows all of its columns and operators and sorts only by title, text and number columns, like the single sort. `Save view` and `Update view` store the active lines, so changed lines must be applied first. A view that the table cannot show completely is never changed.

A status line below the table shows the total, for example `Showing 200 of 1,234 rows`. The total is counted for the filter or view of the rows on screen, about 300 ms after they were loaded or changed, and the table never waits for it. While the total is unknown, after a failed count, or if it is smaller than the number of loaded rows, only the loaded number is shown.

`Change column` renames or deletes a column of the open database. A new name also replaces the old one in the filter, the sort, the drafts and the saved views. A deletion asks first, because the values of the column are lost for all rows; it is refused while a saved view filters or sorts by the column. Requests that use column names, for example an export, cannot run at the same time as such a change.

The checkboxes in front of the rows select rows for one change. While rows are selected, a bar offers `Delete selected rows`, `Set value for selected rows` and `Clear selection`. The API changes at most 50 rows in one request, all of them or none, so more rows are sent in several requests, one after the other. When one fails, the rest is not sent, and the rows that were not changed stay selected. Opening another database, workspace or user also stops the change after the running request. An empty value removes the value from the selected rows; a checkbox is always on or off. A selection ends with another filter, sort, view or database, and `Load more rows` keeps it.

`Export CSV` downloads all rows of the open database with the filter and sort of the rows on screen. Spreadsheet programs run cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return as formulas, so text and column names that start like this get a leading apostrophe; numbers stay unchanged. The export loads the rows in pages, not as a snapshot: if a row is added or deleted while it runs, the file can miss rows.

`Export as Markdown` and `Export as HTML` download the open page as it is on screen, with text that is not saved yet. The file is built in the browser without a request. Markdown has no underline and no colors, and neither format can show every block; a status text then names what is not in the file completely and how often. Child pages and the files in a page are not part of the download.
