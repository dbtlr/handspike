/** Numeric releases whose order is unambiguous across mise backends. */
export const numericRelease = (value: string) => /^\d+(?:\.\d+)*$/u.test(value);

/** Debian policy 5.6.12. The last dash separates the revision, the first colon an epoch. */
export function debianRelease(value: string) {
  const colon = value.indexOf(':');
  if (
    colon !== -1 &&
    (!/^\d+$/u.test(value.slice(0, colon)) || Number(value.slice(0, colon)) > 2147483647)
  ) {
    return false;
  }
  const body = value.slice(colon + 1);
  const dash = body.lastIndexOf('-');
  if (dash !== -1 && !/^[a-zA-Z0-9+.~]+$/u.test(body.slice(dash + 1))) {
    return false;
  }
  return /^[0-9][a-zA-Z0-9.+:~-]*$/u.test(dash === -1 ? body : body.slice(0, dash));
}

export function comparisons(value: string, valid: (release: string) => boolean) {
  const terms = value.split(/ +/u).map((term) => {
    const match = /^(>=|<=|>|<|=)(.+)$/u.exec(term);
    return match && valid(match[2]!) ? { op: match[1]!, bound: match[2]! } : null;
  });
  return terms.every((term) => term !== null) ? terms : undefined;
}

/** All bounds must hold under the manager's ordering. */
export function within(
  value: string,
  range: NonNullable<ReturnType<typeof comparisons>>,
  compare: (a: string, b: string) => number,
) {
  return range.every(({ op, bound }) => {
    const order = compare(value, bound);
    switch (op) {
      case '>': {
        return order > 0;
      }
      case '<': {
        return order < 0;
      }
      case '>=': {
        return order >= 0;
      }
      case '<=': {
        return order <= 0;
      }
      default: {
        return order === 0;
      }
    }
  });
}

export function compareNumeric(a: string, b: string) {
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = BigInt(left[i] ?? 0);
    const y = BigInt(right[i] ?? 0);
    if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

export const shortMise = (version: string) => /^\d+(?:\.\d+)?$/u.test(version);

/** Project installations do not set a global baseline. An installed exact pin can be adopted offline. */
export function currentMise(
  selector: string | undefined,
  resolved: string | undefined,
  versions: readonly string[],
) {
  if (resolved !== undefined) {
    return resolved;
  }
  return selector && numericRelease(selector) && !shortMise(selector) && versions.includes(selector)
    ? selector
    : undefined;
}

export function followsMise(version: string | undefined) {
  return (
    version !== undefined &&
    (version === 'latest' || shortMise(version) || Boolean(comparisons(version, numericRelease)))
  );
}

export function miseSatisfies(selector: string, version: string) {
  if (selector === 'latest') {
    return true;
  }
  if (!numericRelease(version)) {
    return false;
  }
  if (shortMise(selector)) {
    return version === selector || version.startsWith(`${selector}.`);
  }
  const range = comparisons(selector, numericRelease);
  return range ? within(version, range, compareNumeric) : selector === version;
}
