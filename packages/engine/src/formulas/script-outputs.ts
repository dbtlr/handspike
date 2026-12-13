import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import type { FormulaContext } from '../formula/formula.js';
import type { Script } from '../layers/scripts.js';

function required(ctx: FormulaContext, step: string, output: string) {
  const value = ctx.outputs.get(step)?.get(output);
  if (value === undefined) {
    throw new Error(`missing output ${output} from step ${step}`);
  }
  return value;
}

export function environment(
  ctx: FormulaContext,
  step: Pick<Script, 'inputs' | 'outputs' | 'name'>,
  down = false,
) {
  const inputs = Object.entries(step.inputs).map(([key, input]) => [
    key,
    typeof input === 'string' ? input : required(ctx, input.step, input.output),
  ]);
  if (down) {
    for (const key of step.outputs) {
      inputs.push([key, required(ctx, step.name, key)]);
    }
  }
  return Object.fromEntries(inputs);
}

/** A missing file is different from an empty file. Only its consumer needs it. */
export async function readOutputs(executor: Executor, directory: string, names: string[]) {
  const outputs = new Map<string, string>();
  if ((await executor.stat(directory))?.type !== 'directory') {
    throw new Error('the check replaced its output folder');
  }
  const written = new Set(await executor.list(directory));
  for (const name of names) {
    // Match the name exactly even on a volume that ignores case.
    if (!written.has(name)) {
      continue;
    }
    const path = childPath(directory, name);
    if ((await executor.stat(path))?.type !== 'file') {
      throw new Error(`output ${name} must be a file`);
    }
    // Bound memory per output. The operating system can impose a smaller environment limit.
    const bytes = await executor.readFile(path, { maxBytes: 1024 * 1024 });
    if (bytes === null) {
      throw new Error(`output ${name} disappeared`);
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes('\0')) {
      throw new Error(`output ${name} cannot contain NUL`);
    }
    outputs.set(name, text);
  }
  return outputs;
}
