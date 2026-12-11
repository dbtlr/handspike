import type { Provider } from '../capture/types.js';
import { files } from './files.js';

/** Every provider, in the order capture runs and reports them. */
export const providers: readonly Provider[] = [files];

export const providerIds = providers.map((p) => p.id) as [string, ...string[]];
