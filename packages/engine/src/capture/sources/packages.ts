import { keptPackage, packageFormula } from '../../formulas/packages.js';
import { matchesPackage, readBrew } from '../../packages/brew.js';
import { packageObservation } from '../../packages/schema.js';
import { selectionDigest } from '../../packages/selection.js';
import type { CaptureSource } from '../types.js';

export const packages: CaptureSource = {
  id: 'packages',
  description: 'Installed Homebrew items and available updates.',
  appliesTo: (host) => host.os === 'darwin',
  async capture(ctx) {
    const scope = ctx.packages;
    if (!scope) {
      throw new Error('No package selection');
    }
    const kept = (ctx.kept ?? []).filter((entry) => entry.formula === packageFormula.name);
    const checks = kept.flatMap((entry) => keptPackage(entry) ?? []);
    const markers = kept.filter((entry) => entry.recorded === null).map((entry) => entry.thing);
    const selection = selectionDigest(scope);
    if (!scope.inventory && !scope.items.length) {
      if (!kept.length) {
        return { status: 'absent', summary: 'Package reporting disabled' };
      }
      return {
        status: 'captured',
        summary: 'Package reporting disabled',
        data: {
          selection,
          checks,
          markers,
          rows: [],
          installed: false,
          otherOwner: false,
          writable: false,
        },
      };
    }
    const reading = await readBrew(ctx.executor, scope.items);
    const rows = reading.rows.flatMap((row) => {
      const declared = scope.items.some((item) => matchesPackage(row, item));
      if (!declared && !scope.inventory) {
        return [];
      }
      const installedByHandspike = checks.some(
        (check) => check.installedByHandspike && matchesPackage(row, check.item),
      );
      return [{ ...row, declared, installedByHandspike }];
    });
    const data = packageObservation.parse({ ...reading, selection, rows, checks, markers });
    return {
      status: 'captured',
      summary: reading.installed ? `${rows.length} Homebrew items` : 'Homebrew absent',
      data,
    };
  },
};
