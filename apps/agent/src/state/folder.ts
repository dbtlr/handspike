import { join } from 'node:path';

import { EX_CONFIG, FatalError } from '@loomcli/core';

// The Agent's state folder and the files in it. The folder holds two kinds of state that age
// differently (ADR-0040):
//
// - The state-shift log, `agent.db`, which a version may migrate and which a version that cannot
//   read it moves aside into `moved-aside/`.
// - The credential store, `credentials.json`, which every version reads, and which is never moved
//   aside. The statuses the Agent has not yet delivered join it in the never-moved kind when runs
//   are built.
//
// Only the Agent's account may enter the folder: a folder the Agent makes is mode 0700, and each
// file in it mode 0600.

/** Neither `XDG_STATE_HOME` nor `HOME` names a folder to keep the Agent's state in. */
export class NoStateFolderError extends FatalError {
  static override readonly code = 'no-state-folder';
  static override readonly exitCode = EX_CONFIG;

  constructor() {
    super(
      'The Agent cannot find a folder for its state: XDG_STATE_HOME and HOME are both unset or not absolute paths. Set one of them, or pass --state with the folder.',
    );
    this.name = 'NoStateFolderError';
  }
}

/** The files and folders of one state folder, every path absolute. */
export type AgentStatePaths = {
  /** The state folder itself. */
  readonly folder: string;
  /** The state-shift log's SQLite database. */
  readonly log: string;
  /** The credential store. */
  readonly credentials: string;
  /**
   * Where local state this version cannot read is moved, one folder per move, named for the instant
   * of the move in `toISOString` form with `:` replaced by `-`.
   */
  readonly movedAside: string;
};

/** The paths of the files in a state folder. */
export function agentStatePaths(folder: string): AgentStatePaths {
  return {
    credentials: join(folder, 'credentials.json'),
    folder,
    log: join(folder, 'agent.db'),
    movedAside: join(folder, 'moved-aside'),
  };
}

/**
 * The state folder when `--state` is not given: `handspike-agent` under `XDG_STATE_HOME`, else under
 * `HOME/.local/state`. A variable that is unset, empty, or not an absolute path is skipped. Throws
 * `NoStateFolderError` when neither is usable.
 *
 * This resolution is the Hub's `defaultDatabasePath` with another folder name. Both move to the
 * shared service package, as one function over the program's folder name.
 */
export function defaultStateFolder(_env: Readonly<Record<string, string | undefined>>): string {
  throw new Error('not implemented');
}
