import { InvalidFleetFileError } from '../fleet/repo.js';
import { composeValue, isMap } from './values.js';
import type { Origin, Scoped } from './values.js';

type Scalar = boolean | number | string;
export type Variables = ReadonlyMap<string, Scalar>;

// Validate every document before merging. Collect leaves only from the merged map.
function visit(value: unknown, variables?: Map<string, Scalar>, prefix = '') {
  if (!isMap(value)) {
    throw new Error('expected a map of variable names to values');
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === '' || key.includes('.')) {
      throw new Error(`invalid variable key "${key}". Use a nested map for each part of the name`);
    }
    const name = prefix + key;
    if (isMap(item)) {
      visit(item, variables, `${name}.`);
    } else if (
      typeof item === 'string' ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    ) {
      variables?.set(name, item);
    } else {
      throw new Error(`${name} must be a string, finite number or boolean`);
    }
  }
}

export function checkVariables(value: unknown = {}) {
  visit(value);
  return value;
}

export function composeVariables(parts: Scoped<unknown>[], origins: Origin[]): Variables {
  const variables = new Map<string, Scalar>();
  if (parts.length) {
    visit(composeValue(parts, ['variables'], origins), variables);
  }
  return variables;
}

/**
 * Replace each `${name}` in `text` with what `lookup` gives for it, and `$${` with `${`. Works on
 * the declaration's text only. Neither escapes nor inserted data get a second pass. `missing`
 * explains a name that `lookup` does not know.
 */
export function substituteWith(
  text: string,
  lookup: (name: string) => Scalar | undefined,
  declaration: string,
  missing: (name: string, token: string) => string,
): Scalar {
  let result = '';
  let start = 0;
  for (const match of text.matchAll(/\$\$?\{([^}]*)\}/gu)) {
    const [token, name = ''] = match;
    result += text.slice(start, match.index);
    if (token.startsWith('$$')) {
      result += token.slice(1);
    } else {
      const value = lookup(name);
      if (value === undefined) {
        throw new InvalidFleetFileError(declaration, [missing(name, token)]);
      }
      if (token === text) {
        return value;
      }
      result += String(value);
    }
    start = match.index + token.length;
  }
  return result + text.slice(start);
}

export function substituteScalar(text: string, variables: Variables, declaration: string): Scalar {
  return substituteWith(
    text,
    (name) => variables.get(name),
    declaration,
    (name, token) =>
      `missing variable ${name}. Define it in variables.yaml or escape the reference as $${token}`,
  );
}

export function substituteText(text: string, variables: Variables, declaration: string) {
  return String(substituteScalar(text, variables, declaration));
}
