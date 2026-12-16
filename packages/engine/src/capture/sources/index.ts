import type { CaptureSource } from '../types.js';
import { files } from './files.js';
import { keys } from './keys.js';

/** Sources read on each capture, in order. The Agent observes scripts when it checks them. */
export const captureSources: readonly CaptureSource[] = [files, keys];

export const captureSourceIds = captureSources.map((p) => p.id) as [string, ...string[]];

// Earlier Agents lack script or package observations. Once the Agent reports one, the Hub
// must account for it, including a failure, just as for every other source.
export function currentCaptureSourceIds(state: Readonly<Record<string, unknown>>) {
  return [
    ...captureSourceIds,
    ...['scripts', 'packages', 'jobs'].filter((id) => Object.hasOwn(state, id)),
  ];
}
