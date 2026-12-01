import { isAbsolute, join } from 'node:path';

import { EX_CONFIG, FatalError } from '@loomcli/core';

/** Neither `XDG_STATE_HOME` nor `HOME` names a folder to keep a program's state in. */
export class NoStateFolderError extends FatalError {
  static override readonly code = 'no-state-folder';
  static override readonly exitCode = EX_CONFIG;

  constructor() {
    super(
      'No folder to keep state in: XDG_STATE_HOME and HOME are both unset or not absolute paths. Set one of them, or name the state location on the command line.',
    );
    this.name = 'NoStateFolderError';
  }
}

const usable = (value: string | undefined): value is string =>
  value !== undefined && value !== '' && isAbsolute(value);

/**
 * The folder a program keeps its state in when none is given: `folderName` under `XDG_STATE_HOME`,
 * else under `HOME/.local/state`. A variable that is unset, empty, or not an absolute path is
 * skipped. Throws `NoStateFolderError` when neither is usable.
 */
export function defaultStateFolder(
  env: Readonly<Record<string, string | undefined>>,
  folderName: string,
): string {
  const { HOME: home, XDG_STATE_HOME: state } = env;
  if (usable(state)) {
    return join(state, folderName);
  }
  if (usable(home)) {
    return join(home, '.local', 'state', folderName);
  }
  throw new NoStateFolderError();
}
