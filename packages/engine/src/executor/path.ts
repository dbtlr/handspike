/**
 * The path rule every executor applies (ADR-0034). These functions read only the text of a path
 * and never the filesystem, so an executor that acts over SSH applies the same rule on the Hub.
 * A rejection is an `Error` whose message starts `EINVAL: `, names the path as JSON so that odd
 * characters show, and says which rule it failed.
 */

function invalid(path: unknown, reason: string): Error {
  return new Error(`EINVAL: ${JSON.stringify(path)} ${reason}`);
}

/** Rejects text that no path can hold: a value that is not a string, an unpaired surrogate, a NUL. */
function checkText(text: unknown, shown: unknown): string {
  if (typeof text !== 'string') {
    throw invalid(shown, 'is not a string');
  }
  if (!text.isWellFormed()) {
    throw invalid(shown, 'is not well-formed Unicode: it holds an unpaired surrogate');
  }
  if (text.includes('\0')) {
    throw invalid(shown, 'holds a NUL character');
  }
  return text;
}

/** The rule applied to `path`, with a rejection naming `shown`, the path as its caller gave it. */
function applyRule(path: string, shown: string): string {
  checkText(path, shown);
  if (!path.startsWith('/')) {
    throw invalid(shown, 'does not start with /');
  }
  const parts = path.split('/');
  if (parts.includes('..')) {
    throw invalid(shown, 'has a .. part');
  }
  return `/${parts.filter((part) => part !== '' && part !== '.').join('/')}`;
}

/**
 * The path an executor's file methods act on: it must start with `/`, be well-formed Unicode, and
 * hold no NUL; a `..` part rejects; and empty parts and `.` parts are dropped.
 */
export function executorPath(path: string): string {
  return applyRule(path, path);
}

/**
 * A path that is absolute or home-relative, as the same kind: an absolute path goes through
 * `executorPath`; for `~` or a path that starts `~/`, the rule is applied to what comes after the
 * `~`, and the home itself is given as `~`, any other as `~/` and the rest.
 */
export function declaredPath(path: string): string {
  checkText(path, path);
  if (path === '~' || path.startsWith('~/')) {
    const rest = applyRule(path === '~' ? '/' : path.slice(1), path);
    return rest === '/' ? '~' : `~${rest}`;
  }
  if (!path.startsWith('/')) {
    throw invalid(path, 'does not start with / or ~/');
  }
  return applyRule(path, path);
}

/**
 * The path of `name` under `folder`, absolute or home-relative as the folder is (`declaredPath`).
 * The name is one part, or several separated by single slashes, and each part must be a name: an
 * empty name, an empty part, `.`, and `..` reject, and so does a name that starts or ends with a
 * slash.
 */
export function childPath(folder: string, name: string): string {
  const base = declaredPath(folder);
  checkText(name, name);
  if (name === '') {
    throw invalid(name, `is not a name under ${JSON.stringify(folder)}: it is empty`);
  }
  if (name.startsWith('/') || name.endsWith('/')) {
    throw invalid(
      name,
      `is not a name under ${JSON.stringify(folder)}: it starts or ends with a slash`,
    );
  }
  for (const part of name.split('/')) {
    if (part === '' || part === '.' || part === '..') {
      throw invalid(
        name,
        `is not a name under ${JSON.stringify(folder)}: it has an empty, . or .. part`,
      );
    }
  }
  return base === '/' ? `/${name}` : `${base}/${name}`;
}

/**
 * The path a method that changes files acts on: `executorPath`, and the root, `/`, rejects.
 */
export function changeablePath(path: string): string {
  const checked = executorPath(path);
  if (checked === '/') {
    throw invalid(path, 'is the root, which a file change never acts on');
  }
  return checked;
}
