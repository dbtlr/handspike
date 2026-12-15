import { sha256 } from '../capture/files.js';
import { stableJson } from '../settings/values.js';
import { packageSelection } from './schema.js';
import type { PackageManager, PackageScope } from './schema.js';

/**
 * The digest of one manager's part of a selection, which its capture names, so a capture under a
 * prior selection, which could have omitted an item or used another outdated check, is stale.
 * Homebrew's covers `{inventory, items}`, the whole selection an Agent from before mise knew, so
 * that Agent's digest still matches.
 */
export function selectionDigest(
  scope?: Parameters<typeof packageSelection>[0],
  manager: PackageManager = 'brew',
) {
  const { inventory, items, mise = [] } = packageSelection(scope);
  const part: Partial<PackageScope> =
    manager === 'brew' ? { inventory, items } : { inventory, mise };
  return sha256(stableJson(part));
}
