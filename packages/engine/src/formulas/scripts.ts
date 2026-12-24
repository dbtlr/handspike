import { sha256 } from '../capture/files.js';
import { redactText } from '../capture/redact.js';
import { OutcomeUnknownError, unknownAtLimit } from '../executor/bounded.js';
import type { Executor, RunOptions } from '../executor/executor.js';
import { asRoot, NeedsSudoError, requireSudo } from '../executor/sudo.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
import { checkPermission, permissionIssue } from '../inventory/permissions.js';
import {
  dependencies,
  recordedScript,
  scriptInputs,
  scriptMoveOperation,
  scriptOperation,
} from '../layers/scripts.js';
import type {
  Script,
  ScriptMoveOperation,
  ScriptOperation,
  RecordedScript,
} from '../layers/scripts.js';
import { environment, readOutputs } from './script-outputs.js';

// The launcher's own exits. A script's own exit of 128 or more reads as 125, so none is one of them.
const stopped = 193;
const mayStillRun = 194;

// Runs Bash with the arguments after the first, for at most the seconds the first one gives. The
// limit is enforced here because only a program that runs as root can stop one that does. At the
// limit, or when told to stop, it stops every program the script started: those in its process
// group, and those below it in the process tree, which can be in sessions of their own. It suspends
// them before it kills any, so that none starts another unseen. A program the launcher may not
// stop, as one that a user's script started through sudo, is still listed afterwards. So is one in
// an uninterruptible wait. A listing without process 1 hides programs, so it shows nothing.
//
// Bash 3.2 has no wait -n, so a timer signals the launcher. `wait` also returns for a script that
// is suspended, which has not ended. An input can have any name below, so nothing is assigned
// before the script has its environment.
const launch = `
set -f
set -m || exit 125
look() {
  rows=($(/usr/bin/env -i /bin/ps -A -o pid= -o ppid= -o pgid= -o stat= 2>/dev/null))
  more=1
  while [ -n "$more" ]; do
    more=
    for ((i = 0; i < \${#rows[@]}; i += 4)); do
      case $found in *" \${rows[i]} "*) continue;; esac
      if [ "\${rows[i + 2]}" != "$body" ]; then
        case $found in *" \${rows[i + 1]} "*) ;; *) continue;; esac
      fi
      found="$found\${rows[i]} "
      more=1
    done
  done
  live= listed=
  for ((i = 0; i < \${#rows[@]}; i += 4)); do
    [ "\${rows[i]}" != 1 ] || listed=1
    case \${rows[i + 3]} in Z*) continue;; esac
    case $found in *" \${rows[i]} "*) live="$live \${rows[i]}";; esac
  done
}
stop() {
  trap '' USR1 TERM HUP INT
  [ -z "$timer" ] || kill -KILL -- "-$timer" 2>/dev/null
  found=" $body "
  for round in 1 2 3 4 5 6 7 8 9 10; do
    before=$found
    look
    [ -z "$live" ] || kill -STOP $live 2>/dev/null
    [ "$round" = 1 ] || [ "$found" != "$before" ] || break
  done
  for ((round = 0; round < 30; round += 1)); do
    kill -KILL -- "-$body" $live 2>/dev/null
    /bin/sleep 0.1
    look
    [ -n "$live" ] || break
  done
  [ -n "$listed" ] && [ -z "$live" ]
}
trap 'kill -KILL -- "-$!" 2>/dev/null; exit 143' TERM HUP INT
/bin/bash --noprofile --norc "\${@:2}" </dev/null &
body=$!
timer=
trap 'stop; exit 143' TERM HUP INT
trap 'stop && exit ${stopped}; exit ${mayStillRun}' USR1
(/bin/sleep "$1" && kill -USR1 $$) &
timer=$!
while :; do
  wait "$body"
  code=$?
  kill -0 "$body" 2>/dev/null || break
  /bin/sleep 1
done
trap '' USR1
kill -KILL -- "-$timer" 2>/dev/null
`;

// A shell gives 128 or more for a program that a signal ended. The launcher never exits so for the
// script, so such an exit says that the launcher itself died and stopped nothing.
//
// A `program:` fact also looks in ~/.local/bin, so the script must find what is there. It goes last,
// so that it replaces no program the Agent's PATH holds. The entry is added here and not to every
// isolated run, because a sudo without secure_path would pass it on to a root script. A home that
// holds a colon would read as two entries.
const asUser = `
case $HOME in
  *:*) ;;
  *) case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$PATH:$HOME/.local/bin";; esac;;
esac
${launch}
[ "$code" -lt 128 ] || exit 125
exit "$code"
`;

// sudo filters the environment. Deliver declared inputs over the empty stdin
// of a trusted Bash launcher, never in sudo's logged arguments. Encode the
// three meaningful exits so sudo's own refusal cannot look like absence.
const elevated = `
while IFS= read -r -d '' HANDSPIKE_ENV; do
  export "$HANDSPIKE_ENV" || exit 125
done
${launch}
case $code in
  0) exit 90;;
  1) exit 91;;
  2) exit 92;;
  *) exit 125;;
esac
`;

// How long the launcher has past the limit to stop a script and say whether it did. Only a launcher
// that cannot work, or that a slow sudo in front of it delays, takes longer. It is then told to
// stop, and nothing says whether it stopped the script, so the outcome is unknown.
const stopMs = 15_000;

export const failureAdvice =
  'Check the script in scripts.yaml, package setup or the procedure, its inputs and the managed account’s local sudo policy.';

// Standing rules for every command a step lists release its sudo calls. Only one-run authorization
// or full passwordless sudo releases a body that runs as root.
export async function requirePermissions(
  executor: Executor,
  step: Pick<Script, 'elevation' | 'passwordlessSudo'>,
) {
  const listed = step.elevation === 'sudo' && step.passwordlessSudo?.length;
  if (step.elevation && step.elevation !== 'user' && !listed) {
    await requireSudo(executor);
  }
  for (const [index, call] of (step.passwordlessSudo ?? []).entries()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- stop on the first missing permission.
    const answer = await checkPermission(executor, call);
    if (answer !== 'allowed') {
      throw new Error(permissionIssue(index, answer));
    }
  }
}

/** Parses `source` in its environment without running it, and gives what runs it. */
export async function parseBash(
  executor: Executor,
  source: string,
  env: Record<string, string>,
  seconds: number,
  action: string,
  account: 'user' | 'root',
): Promise<() => Promise<number>> {
  if (account === 'root') {
    await requireSudo(executor);
  }
  const deadline = performance.now() + seconds * 1000;
  const root = account === 'root';
  const launchWith = async (args: string[], options: RunOptions) => {
    const [program, before] = root
      ? ['/usr/bin/sudo', [...asRoot, '--', '/bin/bash']]
      : ['/bin/bash', []];
    try {
      return await executor.run(
        program,
        [...before, '--noprofile', '--norc', '-c', root ? elevated : asUser, 'handspike', ...args],
        { ...options, cwd: executor.home, isolated: true },
      );
    } catch (error) {
      // A program that asked for a password can have left another running.
      const ended = error instanceof NeedsSudoError ? error.result : undefined;
      if (ended && ended.code >= 128 && ended.code !== stopped) {
        return ended;
      }
      throw error;
    }
  };
  const invoke = async (args: string[]) => {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      throw new Error(`${action} timed out`);
    }
    const limit = (remainingMs / 1000).toFixed(3);
    const result = await unknownAtLimit(
      launchWith([limit, ...args], {
        timeoutMs: remainingMs + stopMs,
        ...(root
          ? {
              input: Object.entries(env)
                .map(([key, value]) => `${key}=${value}\0`)
                .join(''),
            }
          : { env }),
      }),
    );
    if (result?.code === stopped) {
      throw new Error(`${action} timed out at its limit of ${seconds} s, and was stopped`);
    }
    if (result?.code === mayStillRun) {
      throw new OutcomeUnknownError(
        `${action} reached its limit of ${seconds} s, and a program it started may still run`,
      );
    }
    // A signal ended sudo or the launcher, which then stopped nothing.
    if (result && result.code >= 128) {
      throw new OutcomeUnknownError(
        `${root ? 'root ' : ''}${action} was cut off, and may still run`,
      );
    }
    if (root) {
      if (!result || result.code < 90 || result.code > 92) {
        throw new Error(`root ${action} failed. ${failureAdvice}`);
      }
      return result.code - 90;
    }
    if (!result) {
      throw new Error(`could not start Bash for ${action}`);
    }
    return result.code;
  };
  // Bash itself reports syntax errors as 2, a meaningful result only for a valid check.
  if ((await invoke(['-n', '-c', source])) !== 0) {
    throw new Error(`invalid Bash syntax in ${action}`);
  }
  return async () => invoke(['-c', source]);
}

export async function bash(...script: Parameters<typeof parseBash>): Promise<number> {
  const run = await parseBash(...script);
  return run();
}

// The producer of an absent step that left it no outputs, because that producer is absent too.
function goneProducer(ctx: FormulaContext, step: Script | RecordedScript) {
  if (!('state' in step) || step.state !== 'absent') {
    return undefined;
  }
  return dependencies(step).find((input) => !ctx.outputs.has(input.step))?.step;
}

/**
 * Runs a step's check and gives its exit, 0, 1 or 2. Any other fails. The outputs it wrote are kept
 * for the run when `keepsOutputs` says so of the exit.
 */
export async function runCheck(
  ctx: FormulaContext,
  step: Script | RecordedScript,
  keepsOutputs: (code: number) => boolean,
): Promise<number> {
  const { executor } = ctx;
  ctx.outputs.delete(step.name);
  const env = environment(ctx, step);
  let outputs;
  const directory = await executor.temporaryDirectory();
  let code;
  try {
    code = await bash(
      executor,
      step.check,
      { ...env, HANDSPIKE_OUTPUTS: directory },
      step.checkTimeoutSeconds,
      'check',
      checkAccount(step),
    );
    if (code !== 0 && code !== 1 && code !== 2) {
      throw new Error(`check exited ${code}. ${failureAdvice}`);
    }
    if (keepsOutputs(code)) {
      outputs = await readOutputs(executor, directory, step.outputs);
    }
  } finally {
    await executor.remove(directory);
  }
  if (outputs) {
    ctx.outputs.set(step.name, outputs);
  }
  return code;
}

export async function probe(
  ctx: FormulaContext,
  step: Script | RecordedScript,
): Promise<Probed<number>> {
  const absent = 'state' in step && step.state === 'absent';
  // Its down has nothing left to aim at, and it leaves no outputs for its own consumers.
  const gone = goneProducer(ctx, step);
  if (gone !== undefined) {
    ctx.outputs.delete(step.name);
    return { known: true, found: 1, detail: `already holds: its producer ${gone} is absent` };
  }
  const found = await runCheck(ctx, step, (code) => code === 0 || (absent && code === 2));
  return { known: true, found };
}

// Only the declaration goes into the digest, never the values a check produced.
// Parsed steps have schema order, apart from the environment's arbitrary keys.
export function scriptDigest(step: Script) {
  const inputs = Object.keys(step.inputs)
    .toSorted()
    .map((name) => [name, step.inputs[name]]);
  return sha256(JSON.stringify({ ...step, inputs }));
}

export function checkAccount(step: Script | RecordedScript) {
  return 'state' in step
    ? step.elevation === 'root' && !step.checkAs
      ? 'root'
      : 'user'
    : (step.account ?? 'user');
}

export const scriptThing = (name: string) => `scripts.step:${name}`;

const drift: Drift<ScriptOperation, number, RecordedScript> = {
  recorded: recordedScript,
  requires: (step) => dependencies(step).map((input) => scriptThing(input.step)),
  record(step) {
    if ('retire' in step || step.state === 'absent') {
      return null;
    }
    const { name, check, checkTimeoutSeconds, inputs, outputs } = step;
    if (redactText(check) !== check) {
      throw new Error('cannot keep a check containing a secret');
    }
    return {
      name,
      check,
      checkTimeoutSeconds,
      inputs,
      outputs,
      // After a rollback, a version 1 Agent marks these records as a lost formula version and
      // does not parse them.
      ...(checkAccount(step) === 'root' ? { account: 'root' as const } : {}),
      digest: scriptDigest(step),
    };
  },
  probe,
  holds: (_step, code) => code === 0,
};

export function describePermissions({ passwordlessSudo }: Pick<Script, 'passwordlessSudo'>) {
  const count = passwordlessSudo?.length;
  return count
    ? `, verify ${String(count)} passwordless sudo command${count === 1 ? '' : 's'}`
    : '';
}

// A check needs the authorization and standing permissions its step declares.
async function checkStep(ctx: FormulaContext, step: Script) {
  await requirePermissions(ctx.executor, step);
  return probe(ctx, step);
}

/** Version 2 gives every check, apply and down `HANDSPIKE_STATE`. */
export const scriptStep: Formula<ScriptOperation, number> = {
  name: 'scripts.step',
  version: 2,
  privilege: 'user',
  inputs: scriptOperation,
  changesNetwork: (step) => !('retire' in step) && step.changesNetwork === true,
  subject: (step) => step.name,
  describe: (step) => {
    if ('retire' in step) {
      return `stop monitoring ${step.name}`;
    }
    return `check ${step.name} and run ${step.state === 'absent' ? 'down' : 'apply'} if needed (${step.elevation ?? 'user'}, check as ${checkAccount(step)}${describePermissions(step)})`;
  },
  probe: async (ctx, step) => ('retire' in step ? { known: true, found: 0 } : checkStep(ctx, step)),
  check: (step, code) => 'retire' in step || code === (step.state === 'absent' ? 1 : 0),
  async apply(ctx, step) {
    if ('retire' in step) {
      return { ok: true, detail: 'stop monitoring' };
    }
    await requirePermissions(ctx.executor, step);
    const action = step.state === 'absent' ? 'down' : 'apply';
    const code = await bash(
      ctx.executor,
      step[action]!,
      environment(ctx, step, action === 'down'),
      step.changeTimeoutSeconds,
      action,
      step.elevation === 'root' ? 'root' : 'user',
    );
    return {
      ok: code === 0,
      detail: `${action} exited ${code}${code ? `. ${failureAdvice}` : ''}`,
    };
  },
  drift,
};

/** The id of the move of a step's kept check from its old name to its new one. */
export const scriptMoveThing = (from: string, to: string) =>
  `scripts.move:${JSON.stringify([from, to])}`;

/** The old and new step names a move's id carries, or undefined for any other id. */
export function scriptMoveNames(id: string): { from: string; to: string } | undefined {
  const prefix = 'scripts.move:';
  if (!id.startsWith(prefix)) {
    return undefined;
  }
  try {
    const names: unknown = JSON.parse(id.slice(prefix.length));
    if (
      Array.isArray(names) &&
      names.length === 2 &&
      typeof names[0] === 'string' &&
      typeof names[1] === 'string'
    ) {
      return { from: names[0], to: names[1] };
    }
  } catch {
    // Not a move's id.
  }
  return undefined;
}

/**
 * Version 1 carries the check the Agent keeps for a step over to the step's new name, when only
 * the name changed. It runs nothing on the Node: it finds the kept check by its old name and
 * digest, and its completion keeps the step's recorded form under the new name with how the check
 * last fared (`Kept` `move`). An Agent that keeps no such check fails it, and keeps what it has.
 */
export const scriptMove: Formula<ScriptMoveOperation, true> = {
  name: 'scripts.move',
  version: 1,
  privilege: 'user',
  inputs: scriptMoveOperation,
  subject: ({ from, step }) => JSON.stringify([from.name, step.name]),
  describe: ({ from, step }) => `move the kept check of ${from.name} to ${step.name}`,
  probe: async (ctx, { from, step }) => {
    const kept = ctx.previous?.get(scriptThing(from.name));
    const recorded =
      kept?.formula === scriptStep.name ? recordedScript.safeParse(kept.recorded).data : undefined;
    if (recorded === undefined || recorded.name !== from.name || recorded.digest !== from.digest) {
      return {
        known: false,
        reason: `the Agent keeps no check of ${from.name} as planned, so there is nothing to move`,
        findings: kept === undefined ? null : { formula: kept.formula, unchecked: kept.unchecked },
      };
    }
    return { known: true, found: true, detail: `kept the check of ${from.name} as ${step.name}` };
  },
  check: (_move, found) => found,
  apply: () => Promise.reject(new Error('a move runs nothing on the Node')),
  drift: 'none',
  moves: ({ from, step }) => ({
    from: scriptThing(from.name),
    to: scriptThing(step.name),
    formula: scriptStep,
    inputs: step,
  }),
};

export const scriptOutputsThing = (name: string) => `scripts.outputs:${name}`;

/**
 * Reads the outputs of a step for its consumers without ever running its apply or down. It runs the
 * step's check as `scripts.step` does, changes nothing and keeps nothing. For an absent step, whose
 * absent consumers' downs run before its own, the outputs stay in the run when the check exits 0 or
 * 2, both of which mean the step is still there. A present step, which a procedure's stage keeps
 * from being applied, must hold: any other exit fails the read.
 */
export const scriptOutputs: Formula<Exclude<ScriptOperation, { retire: true }>, number> = {
  name: 'scripts.outputs',
  version: 1,
  privilege: 'user',
  inputs: scriptInputs,
  subject: (step) => step.name,
  describe: (step) =>
    `read the outputs of ${step.name} for ${step.state === 'absent' ? 'the downs of its consumers' : 'its consumers'}`,
  probe: async (ctx, step) => {
    const probed = await checkStep(ctx, step);
    if (!probed.known || probed.detail !== undefined) {
      return probed;
    }
    if (step.state === 'present' && probed.found !== 0) {
      throw new Error(
        `the check of ${step.name} exited ${String(probed.found)}, so it has no outputs to read, and its apply does not run here`,
      );
    }
    const detail =
      probed.found === 1 ? `${step.name} is already absent` : `read the outputs of ${step.name}`;
    return { ...probed, detail };
  },
  check: () => true,
  apply: () => Promise.reject(new Error('reading outputs changes nothing')),
  drift: 'none',
};
