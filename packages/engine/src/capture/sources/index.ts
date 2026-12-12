import type { CaptureSource } from '../types.js';
import { files } from './files.js';

/** Every capture source, in the order capture runs and reports them. */
export const captureSources: readonly CaptureSource[] = [files];

export const captureSourceIds = captureSources.map((p) => p.id) as [string, ...string[]];
