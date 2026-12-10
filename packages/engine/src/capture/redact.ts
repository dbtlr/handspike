import { createHash } from 'node:crypto';

/**
 * Redaction for captured state (ADR-0028). A secret is replaced by a short fingerprint, so drift
 * in the value is still visible while the value itself never reaches the repository.
 */

/** Key names whose values are treated as secrets. */
const secretKey =
  /(token|secret|passw(or)?d|api[_-]?key|apikey|authorization|credential|private[_-]?key|bearer|cookie|session[_-]?key)/i;

/** Values that look like credentials whatever key holds them. */
const secretValue = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style keys
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bops_[A-Za-z0-9_-]{20,}/g, // 1Password service account tokens
  // handspike credentials (ADR-0042), with no word boundary on either side: one can follow the `n`
  // of an escaped line break or the `20` of `%20`, or run into a suffix such as `-old`, and redacting
  // text that only looks like one costs nothing.
  /hs_(?:agent|hub|cli)_[A-Za-z0-9_-]{43}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
];

export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

export function redacted(value: string): string {
  return `<redacted ${fingerprint(value)}>`;
}

/**
 * The forms a program may print one secret value in: the value itself, the value without a leading
 * authorization scheme word such as `Bearer`, since the credential is what follows it, and each of
 * those as it reads inside JSON text, with its quotes and backslashes escaped. Whatever removes a
 * secret from text removes every form.
 */
export function secretForms(value: string): string[] {
  const credential = value.replace(/^(?:Bearer|Basic|Token|Digest)\s+/i, '');
  return [
    ...new Set([value, credential].flatMap((form) => [form, JSON.stringify(form).slice(1, -1)])),
  ];
}

/**
 * A URL without the user and password an `http` or `https` URL can carry before its host, where
 * a token is often kept. Any other text is returned as it is, so `git@example.com:a/b` and an
 * `ssh://` URL keep their user, which is not a secret.
 */
export function withoutUserInfo(url: string): string {
  // A `/`, `?`, or `#` ends the host, so an `@` after one is not the end of a user. The user info
  // runs to the last `@` before that, as a URL parser reads it, so a raw `@` in a password is inside it.
  return url.replace(userInfo, '$1');
}

/**
 * The scheme of an http or https URL, after any whitespace before it, then the user and password
 * before its host. Git keeps a remote's value as it was given, a leading space included.
 */
const userInfo = /^(\s*https?:\/\/)([^/?#]*)@/i;

/**
 * What a program printed after it was given `url`, with the URL's user and password removed in
 * each form the program may print them: inside the URL, and inside a shorter one, as git names a
 * URL without its path. A password, or a user that stands alone and so is a token, is also
 * removed wherever else it appears.
 */
export function withoutUserInfoOf(url: string, text: string): string {
  const info = userInfo.exec(url)?.[2];
  if (info === undefined) {
    return text;
  }
  const [user = '', ...rest] = info.split(':');
  const secret = rest.length > 0 ? rest.join(':') : user;
  const plain = text.split(`${info}@`).join('');
  return secret === '' ? plain : plain.split(secret).join(redacted(secret));
}

/** An `op://` reference is a pointer, not a secret, so it stays readable. */
const isReference = (value: string): boolean => value.startsWith('op://');

export function redactString(value: string): string {
  let out = value;
  for (const pattern of secretValue) {
    out = out.replace(pattern, (match) => redacted(match));
  }
  return out;
}

/**
 * Redacts a parsed JSON or TOML value: secret-named keys lose their values, every string is scanned.
 * A value that is compared, as the git provider, the harness adapters, and the planners redact it,
 * is put in the `~/` form (`homeRelative`) first, so both sides take a fingerprint over the same
 * text (ADR-0039). File contents, which are only shown, are redacted as they are read.
 */
export function redactValue(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key !== undefined && secretKey.test(key) && value !== '' && !isReference(value)) {
      return redacted(value);
    }
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, key));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, k)]));
  }
  return value;
}

/** `export NAME=value`, `NAME=value`, and `set -x NAME value` style assignments in shell text. */
const assignment = /^(\s*(?:export\s+|declare\s+-x\s+)?)([A-Za-z_][A-Za-z0-9_]*)(=)(.*)$/;

/** Redacts shell or env-file text line by line: secret-named assignments lose their values. */
export function redactText(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const match = assignment.exec(line);
      if (match !== null) {
        const [, lead, name, eq, rest] = match as unknown as [
          string,
          string,
          string,
          string,
          string,
        ];
        const bare = rest.trim().replace(/^["']|["']$/g, '');
        if (secretKey.test(name) && bare !== '' && !isReference(bare) && !bare.startsWith('$')) {
          return `${lead}${name}${eq}${redacted(bare)}`;
        }
      }
      return redactString(line);
    })
    .join('\n');
}
