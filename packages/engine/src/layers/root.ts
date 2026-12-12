import type { CaptureScope } from '../capture/types.js';
import { ownedFilePaths } from '../plan/files.js';
import type { Composed } from './compose.js';

/** Everything capture needs from the layers: the paths of the files they own. */
export const captureScope = (composed: Composed): CaptureScope => ({
  files: ownedFilePaths(composed),
});
