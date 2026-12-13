import { sha256 } from '../capture/files.js';
import { stableJson } from '../settings/values.js';
import { packageSelection } from './schema.js';
import type { PackageScope } from './schema.js';

// A prior selection could have omitted a package or used a different outdated check.
export function selectionDigest(scope?: PackageScope) {
  return sha256(stableJson(packageSelection(scope)));
}
