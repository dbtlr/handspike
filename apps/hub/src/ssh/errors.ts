import {
  EX_CONFIG,
  EX_NOPERM,
  EX_UNAVAILABLE,
  escapeControlCharacters,
  FatalError,
} from '@loomcli/core';

// The failures of the Hub's SSH connection (ADR-0045). No message ever holds a password: a message
// names the machine, and at most the last line `ssh` wrote, which never holds one.

/** The machine offered a host key that is not pinned, or its declared keys differ from the pin. */
export class HostKeyRefusedError extends FatalError {
  static override readonly code = 'host-key-refused';
  static override readonly exitCode = EX_NOPERM;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'HostKeyRefusedError';
  }
}

/** The Hub has no Agent build for the machine's build target, or the target is none it builds. */
export class UnsupportedTargetError extends FatalError {
  static override readonly code = 'unsupported-target';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'UnsupportedTargetError';
  }
}

/** The machine refused the login's credential. */
export class LoginRefusedError extends FatalError {
  static override readonly code = 'login-refused';
  static override readonly exitCode = EX_NOPERM;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'LoginRefusedError';
  }
}

/**
 * The connection could not be made or used for another reason: the machine could not be reached,
 * a program the Hub runs before the build is in place failed, or the installed copy is not safe to
 * run.
 */
export class SshConnectionError extends FatalError {
  static override readonly code = 'ssh-connection-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'SshConnectionError';
  }
}

/** A machine, login, or option the connection cannot use as given. */
export class SshSettingError extends FatalError {
  static override readonly code = 'ssh-setting-invalid';
  static override readonly exitCode = EX_CONFIG;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'SshSettingError';
  }
}

/** The login account cannot act as the account an executor needs, through sudo. */
export class SudoRefusedError extends FatalError {
  static override readonly code = 'sudo-refused';
  static override readonly exitCode = EX_NOPERM;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'SudoRefusedError';
  }
}

/**
 * An executor was asked to act as another account than the login, where the installed copy is the
 * login account's own (ADR-0045): a copy that account can change never runs elevated.
 */
export class ElevationRefusedError extends FatalError {
  static override readonly code = 'elevation-refused';
  static override readonly exitCode = EX_NOPERM;

  constructor(message: string) {
    super(escapeControlCharacters(message));
    this.name = 'ElevationRefusedError';
  }
}

/** A diagnostic failure after login. It cannot, by itself, stop adoption. */
export class InspectionFailedError extends FatalError {
  static override readonly code = 'inspection-failed';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'InspectionFailedError';
  }
}
