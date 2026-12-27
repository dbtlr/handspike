import { createHash } from 'node:crypto';

/** A public key. `id` is its type and base64 data, which identify it wherever it appears. */
export type PublicKey = { fingerprint: string; id: string; type: string };
/** One line of a key file that is neither blank nor a comment. */
export type KeyLine = { authority: boolean; comment: string; key: PublicKey | null };

// The data repeats its type, then holds one or more fields, each after its 4-byte length.
function keyOf(type: string | undefined, data: string | undefined): PublicKey | null {
  if (!type || !data) {
    return null;
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) {
    return null;
  }
  const fields: Buffer[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + 4 > bytes.length) {
      return null;
    }
    const end = at + 4 + bytes.readUInt32BE(at);
    if (end > bytes.length) {
      return null;
    }
    fields.push(bytes.subarray(at + 4, end));
    at = end;
  }
  if (fields.length < 2 || fields[0]?.toString('latin1') !== type) {
    return null;
  }
  const hash = createHash('sha256').update(bytes).digest('base64').replaceAll('=', '');
  return { fingerprint: `SHA256:${hash}`, id: `${type} ${data}`, type };
}

/** Reads one declared key: a type, its data and an optional comment. Certificates are not keys. */
export function parsePublicKey(text: string): PublicKey | null {
  if (/[\r\n]/u.test(text)) {
    return null;
  }
  const [type, data] = text.trim().split(/[ \t]+/u);
  return type?.includes('-cert-') ? null : keyOf(type, data);
}

// Options may hold spaces inside double quotes, where a backslash escapes a quote.
const optionsField = /^(?:"(?:\\.|[^"\\])*"|[^\s"])+/u;

function readLine(line: string): KeyLine | null {
  const text = line.trim();
  if (!text || text.startsWith('#')) {
    return null;
  }
  const options = optionsField.exec(text)?.[0] ?? '';
  for (const [prefix, rest] of [
    ['', text],
    [options, text.slice(options.length).trim()],
  ] as const) {
    const [, type, data, comment = ''] = /^(\S+)[ \t]+(\S+)(?:[ \t]+(.*))?$/u.exec(rest) ?? [];
    const key = keyOf(type, data);
    if (key) {
      // The value of another option may hold the same word, and only inside quotes.
      const names = prefix.replaceAll(/"(?:\\.|[^"\\])*"/gu, '');
      const authority = /(?:^|,)cert-authority(?:,|$)/iu.test(names);
      return { authority, comment: Buffer.from(comment, 'latin1').toString(), key };
    }
  }
  return { authority: false, comment: '', key: null };
}

/**
 * Reads a key file held as latin1 text, so that every byte survives a write. A line that is not
 * understood is reported without a key.
 */
export function readKeys(file: string): KeyLine[] {
  return file.split('\n').flatMap((line) => readLine(line) ?? []);
}

/** The keys a file lets log in. A certificate authority's key does not log in itself. */
export function loginKeys(file: string): Set<string> {
  return new Set(readKeys(file).flatMap(({ authority, key }) => (key && !authority ? key.id : [])));
}

export function addKeys(file: string, keys: readonly { device: string; id: string }[]): string {
  const start = file && !file.endsWith('\n') ? `${file}\n` : file;
  return start + keys.map(({ device, id }) => `${id} handspike:${device}\n`).join('');
}

export function removeKeys(file: string, ids: ReadonlySet<string>): string {
  return file
    .split('\n')
    .filter((line) => {
      const read = readLine(line);
      return !read?.key || read.authority || !ids.has(read.key.id);
    })
    .join('\n');
}
