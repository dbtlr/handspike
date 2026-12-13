import { sha256 } from '../capture/files.js';
import { redactText } from '../capture/redact.js';
import type { Executor } from '../executor/executor.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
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

async function bash(
  executor: Executor,
  source: string,
  env: Record<string, string>,
  seconds: number,
  action: string,
) {
  const deadline = performance.now() + seconds * 1000;
  const invoke = async (args: string[]) => {
    const timeoutMs = deadline - performance.now();
    if (timeoutMs <= 0) {
      throw new Error(`${action} timed out`);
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
    );
    if (code !== 0 && code !== 1 && code !== 2) {
      throw new Error(`check exited ${code}`);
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
    return { name, check, checkTimeoutSeconds, inputs, outputs, digest: scriptDigest(step) };
  },
  probe,
  holds: (_step, code) => code === 0,
};

export const scriptStep: Formula<ScriptOperation, number> = {
  name: 'scripts.step',
  version: 1,
  privilege: 'user',
  inputs: scriptOperation,
  subject: (step) => step.name,
  describe: (step) =>
    'retire' in step
      ? `stop monitoring ${step.name}`
      : `check ${step.name} and run ${step.state === 'absent' ? 'down' : 'apply'} if needed`,
  probe: async (ctx, step) => ('retire' in step ? { known: true, found: 0 } : probe(ctx, step)),
  check: (step, code) => 'retire' in step || code === (step.state === 'absent' ? 1 : 0),
  async apply(ctx, step) {
    if ('retire' in step) {
      return { ok: true, detail: 'stop monitoring' };
    }
    const action = step.state === 'absent' ? 'down' : 'apply';
    const code = await bash(
      ctx.executor,
      step[action]!,
      environment(ctx, step, action === 'down'),
      step.changeTimeoutSeconds,
      action,
    );
    return { ok: code === 0, detail: `${action} exited ${code}` };
  },
  drift,
};
