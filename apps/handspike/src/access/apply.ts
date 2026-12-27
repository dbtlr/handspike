import { addKeys, loginKeys, removeKeys } from './keys.js';
import { own, stepsOf } from './plan.js';
import type { Facts, Observed } from './plan.js';
import type { Attempt, Held, Login } from './record.js';
import { readObserved, readScript, unwritten, writeScript } from './remote.js';
import type { Write } from './remote.js';
import type { Connection } from './ssh.js';

type Work = {
  blocked: Attempt['blocked'];
  connection: Pick<Connection, 'login' | 'run'>;
  facts: Facts;
  node: string;
  planId: string;
  save: (held: Held, attempt: Attempt) => void;
  signal: AbortSignal;
  wait: (ms: number) => Promise<void>;
};
type Report = Attempt['steps'][number] & { id: string };
type Seen = Exclude<Observed, { blocked: string }>;
type Written = { kind: 'written' } | { kind: 'failed'; why: string } | { kind: 'uncertain' };

const retryWait = 2000;

function outcomeOf(
  steps: readonly Report[],
  blocked: Attempt['blocked'],
  broken: readonly string[],
): Attempt['outcome'] {
  const actions = steps.filter(({ action }) => action !== null);
  const verified = actions.filter(({ outcome }) => outcome === 'verified');
  if (actions.some(({ outcome }) => outcome === 'uncertain')) {
    return 'uncertain';
  }
  if (!verified.length) {
    return 'failed';
  }
  const failedLogin =
    broken.length > 0 || steps.some(({ login }) => login === 'refused' || login === 'no-answer');
  return verified.length === actions.length && !failedLogin && !blocked.length
    ? 'verified'
    : 'partial';
}

/** Carries out the steps of a plan that was just confirmed against the Node. */
export async function applySteps(work: Work): Promise<Attempt> {
  const { blocked, connection, facts, node, planId, save, signal, wait } = work;
  const { connectAs } = facts.declared;
  const held: Held = structuredClone(facts.held);
  // The starting login comes last, so everything else is done while it is untouched.
  const accounts = Object.keys(facts.observed).toSorted(
    (a, b) => Number(a === connectAs) - Number(b === connectAs),
  );
  const steps: Report[] = accounts.flatMap((account) =>
    stepsOf(facts, account).map((step) =>
      Object.assign(step, { login: null, outcome: 'unattempted' as const }),
    ),
  );
  const files = new Map<string, Seen>();
  const survivors = new Map<string, string[]>();
  const at = new Date().toISOString();
  /** Why no further change is started. */
  let stopped: string | undefined;
  /** Logins that were already broken, which do not stop the run. */
  const broken: string[] = [];

  const report = (outcome: Attempt['outcome'], reported: readonly Report[] = steps): Attempt => ({
    at,
    blocked,
    kind: 'apply',
    node,
    outcome,
    planId,
    ...(stopped === undefined && !broken.length
      ? {}
      : { reason: [stopped, ...broken].filter((why) => why !== undefined).join(' ') }),
    steps: reported.map((step) => ({
      account: step.account,
      action: step.action,
      device: step.device,
      fingerprint: step.fingerprint,
      login: step.login,
      outcome: step.outcome,
    })),
  });

  function stop(why: string) {
    stopped ??= `${why} Later changes were not started.`;
  }

  function keysOf(account: string) {
    const keys = own(held, account) ?? {};
    held[account] = keys;
    return keys;
  }

  function settle(group: readonly Report[], outcome: Report['outcome']) {
    for (const step of group) {
      step.outcome = outcome;
    }
  }

  async function login(account: string, id: string, retries = 0): Promise<Login> {
    let result = await connection.login(account, id);
    for (let left = retries; left > 0 && result !== 'works' && result !== 'not-tested'; left--) {
      // eslint-disable-next-line no-await-in-loop
      await wait(retryWait);
      // eslint-disable-next-line no-await-in-loop
      result = await connection.login(account, id);
    }
    const key = own(held, account)?.[id];
    if (key && result !== 'not-tested') {
      key.login = result;
    }
    return result;
  }

  /** Writes, then trusts only what the file holds afterwards. */
  async function write(account: string, wanted: Write): Promise<Written> {
    const owner = files.get(account);
    if (!owner) {
      return { kind: 'failed', why: 'The account was not read.' };
    }
    const session = await connection.run(account, writeScript(wanted, owner));
    if (session.kind === 'refused') {
      return { kind: 'failed', why: session.reason };
    }
    const why = session.kind === 'done' ? unwritten[session.code] : undefined;
    if (why !== undefined) {
      return { kind: 'failed', why };
    }
    const reading = await connection.run(account, readScript);
    const after = reading.kind === 'done' ? readObserved(reading.out) : undefined;
    const holds =
      after &&
      !('blocked' in after) &&
      after.file === wanted.to &&
      (wanted.to === null || after.mode === wanted.mode);
    return holds ? { kind: 'written' } : { kind: 'uncertain' };
  }

  /** Tests a key that was just installed or taken over. A failure stops the run. */
  async function testNew(step: Report) {
    step.login = await login(step.account, step.id, 1);
    if (step.login === 'refused' || step.login === 'no-answer') {
      const answer = step.login === 'refused' ? 'was refused' : 'got no answer';
      stop(
        `The login to ${step.account} with the key of ${step.device} ${answer}. The key stays in place.`,
      );
    } else if (step.login === 'works') {
      // From here on this login must survive too.
      survivors.get(step.account)?.push(step.id);
    }
  }

  /** Puts the previous file back when a login that must survive a write no longer works. */
  async function keepLogins(account: string, done: Write, mode: string): Promise<Written> {
    for (const id of survivors.get(account) ?? []) {
      // eslint-disable-next-line no-await-in-loop
      const result = await login(account, id, 2);
      if (result !== 'works') {
        // eslint-disable-next-line no-await-in-loop
        const undone = await write(account, { from: done.to, mode, to: done.from });
        return undone.kind === 'written'
          ? { kind: 'failed', why: 'put back' }
          : { kind: 'uncertain' };
      }
    }
    return { kind: 'written' };
  }

  async function carryOut(account: string, action: 'add' | 'remove') {
    const group = steps.filter((step) => step.account === account && step.action === action);
    const seen = files.get(account);
    if (!group.length || !seen) {
      return;
    }
    const text = seen.file ?? '';
    const to =
      action === 'add' ? addKeys(text, group) : removeKeys(text, new Set(group.map((s) => s.id)));
    const wanted: Write = { from: seen.file, mode: '600', to };
    settle(group, 'uncertain');
    const written = await write(account, wanted);
    if (written.kind === 'failed') {
      settle(group, 'failed');
      stop(`The key file of ${account} was not changed. ${written.why}`);
      return;
    }
    if (written.kind === 'uncertain') {
      stop(
        `Could not confirm what the key file of ${account} holds. Check that you can still log in, then plan again.`,
      );
      return;
    }
    const kept = await keepLogins(account, wanted, seen.mode ?? '600');
    if (kept.kind !== 'written') {
      settle(group, kept.kind === 'failed' ? 'undone' : 'uncertain');
      const ending =
        kept.kind === 'failed'
          ? 'so its key file was put back.'
          : 'and putting its key file back could not be confirmed. Check that you can still log in.';
      stop(`A login to ${account} that worked before stopped working, ${ending}`);
      return;
    }
    files.set(account, { ...seen, file: to, mode: '600' });
    settle(group, 'verified');
    const keys = keysOf(account);
    for (const step of group) {
      if (action === 'remove') {
        delete keys[step.id];
      } else {
        keys[step.id] = { device: step.device, login: null, state: 'managed' };
        // Test every new key, so that one failure does not hide another.
        // eslint-disable-next-line no-await-in-loop
        await testNew(step);
      }
    }
  }

  for (const account of accounts) {
    const seen = own(facts.observed, account);
    if (!seen || 'blocked' in seen) {
      continue;
    }
    files.set(account, seen);
    const mine = steps.filter((step) => step.account === account);
    if (!mine.some(({ action }) => action === 'add' || action === 'remove')) {
      continue;
    }
    const leaving = new Set(mine.flatMap(({ action, id }) => (action === 'remove' ? [id] : [])));
    const working: string[] = [];
    for (const id of loginKeys(seen.file ?? '')) {
      if (!facts.testable.has(id) || leaving.has(id)) {
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      if ((await login(account, id)) === 'works') {
        working.push(id);
      } else {
        const name = mine.find((step) => step.id === id)?.device;
        broken.push(
          `The login to ${account} with ${name === undefined ? 'an unmanaged key' : `the key of ${name}`} already failed before this change.`,
        );
      }
    }
    survivors.set(account, working);
  }

  // Record what is about to happen first. A crash must leave neither a usable plan nor a key that
  // no later plan offers to remove.
  for (const { account, action, device, id } of steps) {
    if (action === 'add') {
      const keys = keysOf(account);
      keys[id] = { device, login: null, state: keys[id]?.state ?? 'possible' };
    }
  }
  const pending = steps.map((step) => ({
    ...step,
    outcome: step.action === null ? step.outcome : ('uncertain' as const),
  }));
  save(held, report('uncertain', pending));

  for (const step of steps) {
    const keys = keysOf(step.account);
    const key = keys[step.id];
    if (step.action === 'forget') {
      delete keys[step.id];
      step.outcome = 'verified';
    } else if (step.action === 'manage') {
      keys[step.id] = { device: step.device, login: key?.login ?? null, state: 'managed' };
      step.outcome = 'verified';
      // eslint-disable-next-line no-await-in-loop
      await testNew(step);
    } else if (step.action === null && key) {
      // A device can be renamed without a change on the Node.
      key.device = step.device;
    }
  }

  for (const action of ['add', 'remove'] as const) {
    for (const account of accounts) {
      if (signal.aborted) {
        stop('The command was cancelled.');
      }
      if (stopped === undefined) {
        // eslint-disable-next-line no-await-in-loop
        await carryOut(account, action);
      }
    }
  }

  for (const { account, action, id, outcome } of steps) {
    const settled = outcome !== 'verified' && outcome !== 'uncertain';
    const keys = keysOf(account);
    if (action === 'add' && settled && keys[id]?.state === 'possible') {
      delete keys[id];
    }
  }
  const attempt = report(outcomeOf(steps, blocked, broken));
  save(held, attempt);
  return attempt;
}
