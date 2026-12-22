import type { CaptureScope } from '../capture/types.js';
import { permissionKey } from '../inventory/permissions.js';
import { packageSelection } from '../packages/schema.js';
import { ownedFilePaths } from '../plan/files.js';
import { subject } from '../settings/schema.js';
import type { Composed } from './compose.js';

// Whether anything declared runs as root: an elevated step, an apt change, a system schedule, or the
// default setup of Homebrew.
const needsRoot = ({ host, jobs, packages, scripts }: Composed): boolean =>
  [...scripts.values(), ...Object.values(packages?.setup ?? {})].some(
    (step) => step.elevation && step.elevation !== 'user',
  ) ||
  [...(jobs?.values() ?? [])].some((job) => job.availability === 'unattended') ||
  (packages?.items ?? []).some(
    (item) =>
      (item.manager === 'apt' && packages?.aptElevation !== 'user') ||
      (item.manager === 'brew' && host.os === 'darwin'),
  );

/** Everything capture needs from the layers: declared paths and inspection checks, without setting values. */
export const captureScope = (composed: Composed): CaptureScope => {
  const checks = new Set([...composed.scripts.values()].flatMap((step) => step.needsFacts ?? []));
  const commands = new Map(
    [...composed.scripts.values()].flatMap((step) =>
      (step.passwordlessSudo ?? []).map((call) => [permissionKey(call), call] as const),
    ),
  );
  return {
    ...(needsRoot(composed) ? { fullPasswordlessSudo: true } : {}),
    ...(commands.size ? { passwordlessSudo: [...commands.values()] } : {}),
    ...(checks.size ? { needsFacts: [...checks].toSorted() } : {}),
    files: ownedFilePaths(composed),
    ...(composed.jobs?.size
      ? {
          jobs: [
            ...new Set(
              [...composed.jobs.values()].flatMap((job) => (job.account ? [job.account] : [])),
            ),
          ].toSorted(),
        }
      : {}),
    // Every Node reports its package managers: Homebrew on macOS, and mise wherever it is.
    packages: packageSelection(composed.packages),
    ...(composed.keys?.size
      ? {
          keys: [...composed.keys.values()]
            .map(({ path, format, key }) => ({ path, format, key }))
            .toSorted((a, b) => (subject(a) < subject(b) ? -1 : 1)),
        }
      : {}),
  };
};
