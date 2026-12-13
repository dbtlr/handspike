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

/** Work on the declaration's text only. Neither escapes nor inserted data get a second pass. */
export function substituteScalar(text: string, variables: Variables, declaration: string): Scalar {
  let result = '';
  let start = 0;
  for (const match of text.matchAll(/\$\$?\{([^}]*)\}/gu)) {
    const [token, name] = match;
    result += text.slice(start, match.index);
    if (token.startsWith('$$')) {
      result += token.slice(1);
    } else {
      const value = variables.get(name ?? '');
      if (value === undefined) {
        throw new InvalidFleetFileError(declaration, [
          `missing variable ${name}. Define it in variables.yaml or escape the reference as $${token}`,
        ]);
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

export function substituteText(text: string, variables: Variables, declaration: string) {
  return String(substituteScalar(text, variables, declaration));
}

/** Structured leaves retain scalar types. Keys and named list identities stay literal. */
export function substituteValue(
  value: unknown,
  variables: Variables,
  declaration: string,
  listMember = false,
): unknown {
  if (typeof value === 'string') {
    return substituteScalar(value, variables, declaration);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      substituteValue(item, variables, `${declaration}[${index}]`, true),
    );
  }
  if (isMap(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        listMember && key === 'name'
          ? item
          : substituteValue(item, variables, `${declaration}.${key}`),
      ]),
    );
  }
  return value;
}
