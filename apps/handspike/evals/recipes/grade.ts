// Grades a checkout an agent wrote for one scenario against the scenario's reference checkout:
//   bun apps/handspike/evals/recipes/grade.ts <scenario> <candidate checkout>
// It prints each difference in the effective recipes, and what the prompt wants written once but
// is not, and exits 1 when there is one. Script
// steps are compared by shape, so it also prints the candidate's steps for a person to read.
import { resolve } from 'node:path';

import { differences } from './compare.js';
import { effectiveRecipes } from './effective.js';
import { effectiveProcedures, procedureDifferences } from './procedures.js';
import { reuseProblems } from './reuse.js';

const [scenario, candidate] = process.argv.slice(2);
if (scenario === undefined || candidate === undefined) {
  console.error('Usage: bun grade.ts <scenario> <candidate checkout>');
  process.exit(2);
}

const folder = resolve(import.meta.dirname, 'scenarios', scenario);
const reference = await effectiveRecipes(resolve(folder, 'reference'));
const written = await effectiveRecipes(resolve(candidate));
for (const [node, recipe] of Object.entries(written)) {
  for (const [name, step] of Object.entries(recipe.scripts)) {
    console.log(`${node} step ${name}:\n${JSON.stringify(step, null, 2)}\n`);
  }
}
const procedures = await effectiveProcedures(resolve(candidate));
for (const [name, procedure] of Object.entries(procedures)) {
  console.log(`procedure ${name}:\n${JSON.stringify(procedure, null, 2)}\n`);
}
const found = [
  ...differences(reference, written),
  ...procedureDifferences(await effectiveProcedures(resolve(folder, 'reference')), procedures),
  ...(await reuseProblems(folder, resolve(candidate))),
];
console.log(found.length ? found.join('\n') : `The checkout matches the ${scenario} reference.`);
process.exit(found.length ? 1 : 0);
