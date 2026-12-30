import { placeInClosedPage } from './file-placement.js';
import { FileUploads } from './file-uploads.js';

/** All uploads of this tab. They go on when the user opens another page. */
export const fileUploads = new FileUploads({ placeInClosedPage });
