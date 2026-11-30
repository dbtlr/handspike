/**
 * A table of keys: a plain object, or the prototype-less one smol-toml builds for a TOML table.
 * A list is not one, and neither is a date, a TOML date included: a key set on one is lost when
 * the file is written.
 */
export function isTable(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Rewrites the home folder followed by `/` as `~/` in every string of a value, inside each list and
 * table; map keys are kept as written. This is the one form state is compared in (ADR-0039): capture
 * records it, the planner puts a declaration in it, and a formula's check puts both the declared
 * and the live value in it. Nothing is rejected, and a value that is not a string, list, or table,
 * a date for one, is kept as it is. A home given with a trailing slash is the same home. A home of
 * `/` followed by `/` is `//`, which is how `~/` is written in full there, so only `//` becomes
 * `~/`. The home folder directly after `~` is kept, so for a home without `~` in it, a value put in
 * the form twice is the same as one put in it once.
 */
export function homeRelative(value: string, home: string): string;
export function homeRelative(value: unknown, home: string): unknown;
export function homeRelative(value: unknown, home: string): unknown {
  const root = home.replace(/\/+$/, '') || '/';
  // A home folder directly after `~` is already the form, so applying it twice changes nothing.
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const inHome = new RegExp(`(?<!~)${escaped}/`, 'g');
  const rewrite = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v.replace(inHome, '~/');
    }
    if (Array.isArray(v)) {
      return v.map(rewrite);
    }
    if (isTable(v)) {
      return Object.fromEntries(Object.entries(v).map(([k, inner]) => [k, rewrite(inner)]));
    }
    return v;
  };
  return rewrite(value);
}
