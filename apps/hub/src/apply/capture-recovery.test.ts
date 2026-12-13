import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { observedPayloadSchema } from '@handspike/api/report.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { nodeStateStore, stateShiftLog } from '../database/stores.js';
import { at, nodeACheckout, nodeReporter } from './fixture.js';
import { planNode } from './plan.js';

const captured = (hash: string) => ({
  data: { files: [{ exists: true, path: '~/.profile', sha256: hash }] },
  provider: 'files',
  status: 'captured',
  summary: 'one file',
});

test('a failed files capture blocks the plan until a report supplies fresh file hashes', async () => {
  const database = openDatabase(join(makeScratchDirectory('hub-capture-recovery'), 'hub.db'));
  onTestFinished(() => database.close());
  const node = nodeIdentitySchema.parse('node-a');
  nodeCredentials(database).pair(node, at(0));
  const reporter = nodeReporter(database, node);
  const checkout = nodeACheckout({ '.profile': 'export A=1\n' });
  const plan = () => planNode({ checkout, database, now: () => at(5) }, node, 'operator');
  const matching = captured(sha256('export A=1\n'));
  const failed = { provider: 'files', status: 'failed', summary: 'permission denied' };
  const changedHash = sha256('export A=2\n');
  const changed = captured(changedHash);

  const report = (files: JsonValue) => {
    const { answer } = reporter.report({ observed: { files } });
    expect(answer).toMatchObject({ outcome: 'recorded' });
    expect(nodeStateStore(database).get(node)?.state.files).toEqual(files);
  };

  report(matching);
  expect(await plan()).toMatchObject({ kind: 'planned', plan: { changes: [], run: [] } });

  report(failed);
  expect(await plan()).toEqual({
    kind: 'refused',
    refusal: { kind: 'capture-failed', providers: ['files'] },
  });

  report(changed);
  expect(await plan()).toMatchObject({
    kind: 'planned',
    plan: {
      changes: [{ action: 'update', item: '~/.profile' }],
      run: [{ operation: { formula: 'files.file', inputs: { replaces: changedHash } } }],
    },
  });

  const history = stateShiftLog(database)
    .list(node)
    .filter((entry) => entry.kind === 'observed')
    .map((entry) => observedPayloadSchema.parse(entry.payload))
    .filter((entry) => entry.provider === 'files');
  expect(history).toEqual([matching, failed, changed]);
});
