import type { CaptureScope } from '../capture/types.js';
import { ownedFilePaths } from '../plan/files.js';
import { document, workspacesSchema } from '../plan/schemas.js';
import type { Composed } from './compose.js';

/** The workspace root the layers declare, which the capture scope carries; no provider reads it now. */
export const workspaceRoot = (composed: Composed): string =>
  document(composed.data, 'workspaces', workspacesSchema).root;

/** Everything capture needs from the layers: the workspace root and the config files they own. */
export const captureScope = (composed: Composed): CaptureScope => ({
  workspaceRoot: workspaceRoot(composed),
  files: ownedFilePaths(composed),
});
