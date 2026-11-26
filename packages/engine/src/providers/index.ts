import type { Provider } from '../capture/types.js';
import { harnessProvider } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import { apps } from './apps.js';
import { brew } from './brew.js';
import { files } from './files.js';
import { git } from './git.js';
import { handspike } from './handspike.js';
import { mise } from './mise.js';
import { shell } from './shell.js';
import { skills } from './skills.js';
import { workspaces } from './workspaces.js';

/** Every provider, in the order capture runs and reports them. */
export const providers: readonly Provider[] = [
  handspike,
  shell,
  files,
  git,
  mise,
  brew,
  apps,
  workspaces,
  skills,
  ...adapters.map(harnessProvider),
];

export const providerIds = providers.map((p) => p.id) as [string, ...string[]];
