import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { stepShape } from './compare.js';
import { effectiveRecipes } from './effective.js';
import type { EffectiveRecipe } from './effective.js';

/** The steps placed from each text a checkout writes, over every Node, by where the text is. */
function stepsByPlace(recipes: Record<string, EffectiveRecipe>): Map<string, string[]> {
  const places = new Map<string, string[]>();
  for (const [node, recipe] of Object.entries(recipes)) {
    for (const [name, step] of Object.entries(recipe.scripts)) {
      const place = recipe.writtenAt[name]!;
      const placed = `${node}: ${JSON.stringify(stepShape(step, recipe))}`;
      places.set(place, [...(places.get(place) ?? []), placed].toSorted());
    }
  }
  return new Map([...places].toSorted(([a], [b]) => a.localeCompare(b)));
}

/** Which steps share a text, whatever the text is called. */
const sharing = (places: Map<string, string[]>) =>
  [...places.values()].map((steps) => steps.join('\n')).toSorted();

const describePlaces = (places: Map<string, string[]>) =>
  [...places].map(([place, steps]) => `  ${place}\n    ${steps.join('\n    ')}`).join('\n');

/** Every text in a document. A map key counts only as a path, because a name is free. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  return value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, field]) => [
        ...(key.includes('/') ? [key] : []),
        ...textsIn(field),
      ])
    : [];
}

/** Each text in the checkout's YAML that names `folder`, alone or as a part of a path. */
function mentionsOf(folder: string, checkout: string): string[] {
  const inPath = new RegExp(
    `(^|[/\\s"'=:])${RegExp.escape(folder)}/|/${RegExp.escape(folder)}($|[\\s"'])`,
    'u',
  );
  return readdirSync(join(checkout, 'layers'), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.yaml'))
    .toSorted()
    .flatMap((path) =>
      textsIn(Bun.YAML.parse(readFileSync(join(checkout, 'layers', path), 'utf8')))
        .flatMap((text) => text.split('\n'))
        .filter((text) => text === folder || inPath.test(text))
        .map((text) => `layers/${path}: ${text.trim()}`),
    );
}

/**
 * What a candidate writes more than once although its scenario's prompt asks for it once, as
 * sentences. A scenario asks by holding a `reuse.json`: the same script steps then share a text as
 * in the reference, and the folder it names, if any, is one value. A repeat and a named recipe both
 * share a step. This also tells apart steps of one shape, such as a toolchain and an editor
 * registration that both take one folder: one of them shares its text with other projects' steps.
 */
export async function reuseProblems(scenario: string, candidate: string): Promise<string[]> {
  const file = join(scenario, 'reuse.json');
  if (!existsSync(file)) {
    return [];
  }
  const { folder } = JSON.parse(readFileSync(file, 'utf8')) as { folder?: string };
  const problems: string[] = [];
  const wanted = stepsByPlace(await effectiveRecipes(join(scenario, 'reference')));
  const places = stepsByPlace(await effectiveRecipes(candidate));
  if (places.size > wanted.size) {
    problems.push(
      `The reference declares ${wanted.size} script steps and the candidate ${places.size}. Shared steps are written more than once: ${[...places.keys()].join(', ')}`,
    );
  } else if (!isDeepStrictEqual(sharing(places), sharing(wanted))) {
    problems.push(
      `Steps do not share their text as they do in the reference.\n  reference:\n${describePlaces(wanted)}\n  candidate:\n${describePlaces(places)}`,
    );
  }
  const mentions = folder === undefined ? [] : mentionsOf(folder, candidate);
  if (mentions.length > 1) {
    problems.push(
      `The folder ${folder} is written ${mentions.length} times instead of once: ${mentions.join('; ')}`,
    );
  }
  return problems;
}
