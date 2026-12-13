import type { CaptureScope } from '../capture/types.js';
import { packageSelection } from '../packages/schema.js';
import { ownedFilePaths } from '../plan/files.js';
import { subject } from '../settings/schema.js';
import type { Composed } from './compose.js';

/** Everything capture needs from the layers: declared paths and inspection checks, without setting values. */
export const captureScope = (composed: Composed): CaptureScope => {
  const checks = new Set([...composed.scripts.values()].flatMap((step) => step.needsFacts ?? []));
  return {
    ...(checks.size ? { needsFacts: [...checks].toSorted() } : {}),
    files: ownedFilePaths(composed),
    ...(composed.host.os === 'darwin' ? { packages: packageSelection(composed.packages) } : {}),
    ...(composed.keys?.size
      ? {
          keys: [...composed.keys.values()]
            .map(({ path, format, key }) => ({ path, format, key }))
            .toSorted((a, b) => (subject(a) < subject(b) ? -1 : 1)),
        }
      : {}),
  };
};
