import { sha256 } from '../capture/files.js';
import { redactText } from '../capture/redact.js';
import type { Executor } from '../executor/executor.js';
import { NeedsSudoError } from '../executor/sudo.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
import { checkPermission, permissionIssue } from '../inventory/permissions.js';
import { dependencies, recordedScript, scriptOperation } from '../layers/scripts.js';
import type { Script, ScriptOperation, RecordedScript } from '../layers/scripts.js';
import { environment, readOutputs } from './script-outputs.js';

// Bash 3.2 has no wait -n. Job control gives the script its own process group,
// so cancellation reaches the programs it is waiting on as well as Bash.
const supervise = `
set -m || exit 125
trap 'kill -KILL -- "-$!" 2>/dev/null; exit 143' TERM
/bin/bash --noprofile --norc -c "$1" </dev/null &
wait "$!"
`;

// sudo filters the environment. Deliver declared inputs over the empty stdin
// of a trusted Bash launcher, never in sudo's logged arguments. Encode the
// three meaningful exits so sudo's own refusal cannot look like absence.
const elevated = `
while IFS= read -r -d '' HANDSPIKE_ENV; do
  export "$HANDSPIKE_ENV" || exit 125
done
/bin/bash --noprofile --norc "$@" </dev/null
case $? in
  0) exit 90;;
  1) exit 91;;
  2) exit 92;;
  *) exit 125;;
esac
`;

const failureAdvice =
  'Check the script in scripts.yaml or package setup, its inputs and the managed account’s local sudo policy.';

async function requirePermissions(executor: Executor, step: Script) {
  for (const [index, call] of (step.passwordlessSudo ?? []).entries()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- stop on the first missing permission.
    const answer = await checkPermission(executor, call);
    if (answer !== 'allowed') {
      throw new Error(permissionIssue(index, answer));
    }
  }
}

async function bash(
  executor: Executor,
  source: string,
  env: Record<string, string>,
  seconds: number,
  action: string,
  account: 'user' | 'root',
) {
  const deadline = performance.now() + seconds * 1000;
  const invoke = async (args: string[]) => {
    const timeoutMs = deadline - performance.now();
    if (timeoutMs <= 0) {
      throw new Error(`${action} timed out`);
    }
    if (account === 'root') {
      if (!executor.sudoAuthorized) {
        throw new NeedsSudoError();
      }
      const result = await executor.run(
        '/usr/bin/sudo',
        [
          '-k',
          '-A',
          '--',
          '/bin/bash',
          '--noprofile',
          '--norc',
          '-c',
          elevated,
          'handspike',
          ...args,
        ],
        {
          cwd: executor.home,
          isolated: true,
          timeoutMs,
          input: Object.entries(env)
            .map(([key, value]) => `${key}=${value}\0`)
            .join(''),
        },
      );
      if (!result || result.code < 90 || result.code > 92) {
        throw new Error(`root ${action} failed. ${failureAdvice}`);
      }
      return result.code - 90;
    }
    const result = await executor.run('/bin/bash', ['--noprofile', '--norc', ...args], {
      cwd: executor.home,
      env,
      isolated: true,
      timeoutMs,
    });
    if (!result) {
      throw new Error(`could not start Bash for ${action}`);
    }
    return result.code;
  };
  // Bash itself reports syntax errors as 2, a meaningful result only for a valid check.
  if ((await invoke(['-n', '-c', source])) !== 0) {
    throw new Error(`invalid Bash syntax in ${action}`);
  }
  return invoke(['-c', supervise, 'handspike', source]);
}

async function probe(ctx: FormulaContext, step: Script | RecordedScript): Promise<Probed<number>> {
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
    if (code === 0 || ('state' in step && step.state === 'absent' && code === 2)) {
      outputs = await readOutputs(executor, directory, step.outputs);
    }
  } finally {
    await executor.remove(directory);
  }
  if (outputs) {
    ctx.outputs.set(step.name, outputs);
  }
  return { known: true, found: code };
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
      // A version 1 Agent reads managed checks with a strict schema on rollback.
      ...(checkAccount(step) === 'root' ? { account: 'root' as const } : {}),
      digest: scriptDigest(step),
    };
  },
  probe,
  holds: (_step, code) => code === 0,
};

export const scriptStep: Formula<ScriptOperation, number> = {
  name: 'scripts.step',
  version: 1,
  privilege: 'user',
  inputs: scriptOperation,
  changesNetwork: (step) => !('retire' in step) && step.changesNetwork === true,
  subject: (step) => step.name,
  describe: (step) => {
    if ('retire' in step) {
      return `stop monitoring ${step.name}`;
    }
    const count = step.passwordlessSudo?.length;
    const permissions = count
      ? `, verify ${String(count)} passwordless sudo command${count === 1 ? '' : 's'}`
      : '';
    return `check ${step.name} and run ${step.state === 'absent' ? 'down' : 'apply'} if needed (${step.elevation ?? 'user'}, check as ${checkAccount(step)}${permissions})`;
  },
  probe: async (ctx, step) => {
    if ('retire' in step) {
      return { known: true, found: 0 };
    }
    if (step.elevation && step.elevation !== 'user' && !ctx.executor.sudoAuthorized) {
      throw new NeedsSudoError();
    }
    await requirePermissions(ctx.executor, step);
    return probe(ctx, step);
  },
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
