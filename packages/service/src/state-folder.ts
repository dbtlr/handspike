import { isAbsolute, join } from 'node:path';

import { EX_CONFIG, FatalError } from '@loomcli/core';

/**
 * Neither `XDG_STATE_HOME` nor `HOME` names a folder to keep a program's state in, or, for a place
 * that only `HOME` names (`homeOnly`), `HOME` does not. The message names `option`, when there is
 * one, the command-line option that names the state's place instead, such as `--state`.
 */
export class NoStateFolderError extends FatalError {
  static override readonly code = 'no-state-folder';
  static override readonly exitCode = EX_CONFIG;

  constructor(option: string | undefined, homeOnly = false) {
    const instead =
      option === undefined
        ? ''
        : `, or ${option.startsWith('-') ? `pass ${option}` : `set ${option} to the state folder`}`;
    const unset = homeOnly
      ? 'HOME is unset or not an absolute path. Set it'
      : 'XDG_STATE_HOME and HOME are both unset or not absolute paths. Set one of them';
    super(`No folder to keep state in: ${unset}${instead}.`);
    this.name = 'NoStateFolderError';
  }
}

/** The Agent's state folder in the folder state is kept in: `state` in its own `handspike-agent`. */
export const agentStateFolder = 'handspike-agent/state';

/**
 * The Agent's state folder under an account's home when `XDG_STATE_HOME` is not set, where
 * `defaultStateFolder` puts it: the folder the Hub installs the Agent with (ADR-0033).
 */
export const agentStateUnderHome = `.local/state/${agentStateFolder}`;

/** Whether a state variable's `value` names a folder: it is set, not empty, and an absolute path. */
export const usable = (value: string | undefined): value is string =>
  value !== undefined && value !== '' && isAbsolute(value);

/**
 * The folder a program keeps its state in when none is given: `folder` under `XDG_STATE_HOME`,
 * else under `HOME/.local/state`. A variable that is unset, empty, or not an absolute path is
 * skipped. Throws `NoStateFolderError`, naming `option` when given, when neither is usable.
 */
export function defaultStateFolder(
  env: Readonly<Record<string, string | undefined>>,
  {
    folder,
    option,
  }: {
    /** The program's folder name, such as `handspike-hub`. */
    readonly folder: string;
    /**
     * The option that names the state's place instead, for the error, such as `--database`, or
     * none when the place has no other name.
     */
    readonly option?: string;
  },
): string {
  const { HOME: home, XDG_STATE_HOME: state } = env;
  if (usable(state)) {
    return join(state, folder);
  }
  if (usable(home)) {
    return join(home, '.local', 'state', folder);
  }
  throw new NoStateFolderError(option);
}
