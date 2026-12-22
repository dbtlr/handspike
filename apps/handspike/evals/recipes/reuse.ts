import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { effectiveRecipes } from './effective.js';
import type { EffectiveRecipe } from './effective.js';

/** The distinct places a checkout writes its script steps in, over every Node. */
function stepPlaces(recipes: Record<string, EffectiveRecipe>): string[] {
  return [
    ...new Set(Object.values(recipes).flatMap((recipe) => Object.values(recipe.writtenAt))),
  ].toSorted();
}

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
 * sentences. A scenario asks by holding a `reuse.json`: its script steps then share one text each,
 * and the folder it names, if any, is one value. A repeat and a named recipe both share a step.
 */
export async function reuseProblems(scenario: string, candidate: string): Promise<string[]> {
  const file = join(scenario, 'reuse.json');
  if (!existsSync(file)) {
    return [];
  }
  const { folder } = JSON.parse(readFileSync(file, 'utf8')) as { folder?: string };
  const problems: string[] = [];
  const wanted = stepPlaces(await effectiveRecipes(join(scenario, 'reference')));
  const places = stepPlaces(await effectiveRecipes(candidate));
  if (places.length > wanted.length) {
    problems.push(
      `The reference declares ${wanted.length} script steps and the candidate ${places.length}. Shared steps are written more than once: ${places.join(', ')}`,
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
