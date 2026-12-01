// JSON as the Hub and the Agent store and exchange it: the type of a value JSON carries exactly,
// and the canonical writer that makes two equal values write the same text.

/**
 * A value JSON can carry exactly. The type cannot exclude `NaN` or the infinities, so a store
 * throws `TypeError` on a non-finite number rather than writing it as null, and refuses
 * `undefined`, functions, and class instances the same way.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Writes a value as JSON with every object's keys sorted, so two values that are equal as JSON
 * write the same text whatever order their keys were built in. Throws `TypeError` on what JSON
 * cannot carry exactly, which `JSON.stringify` would drop, change, or turn into null.
 */
export function canonicalJson(value: unknown, path = 'value'): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError(`${path} is ${String(value)}, which JSON cannot carry exactly.`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) {
        throw new TypeError(`${path}[${index}] is a hole, which JSON cannot carry exactly.`);
      }
      items.push(canonicalJson(value[index], `${path}[${index}]`));
    }
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object' && isPlainObject(value)) {
    const members = Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], `${path}.${key}`)}`);
    return `{${members.join(',')}}`;
  }
  throw new TypeError(`${path} is ${describeKind(value)}, which JSON cannot carry exactly.`);
}

function describeKind(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    return `an instance of ${value.constructor.name}`;
  }
  return typeof value === 'undefined' ? 'undefined' : `a ${typeof value}`;
}
