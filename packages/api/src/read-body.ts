import type { z } from 'zod';

// Reading the body of a call to the Hub or the Agent, such as a report (ADR-0043) or a push
// (ADR-0044). A body the reader cannot take is malformed, and the answer names the field in one
// sentence and never echoes a value sent, since a report or a run's inputs can carry secret values.

export type ReadBody<T> =
  | { readonly kind: 'read'; readonly value: T }
  | { readonly kind: 'malformed'; readonly detail: string };

// Writes a field's path as code would, such as `operations[1].id`.
function fieldName(path: readonly PropertyKey[]): string {
  return path
    .map((segment, index) => {
      if (typeof segment === 'number') {
        return `[${segment}]`;
      }
      return index === 0 ? String(segment) : `.${String(segment)}`;
    })
    .join('');
}

/**
 * Reads `text` as JSON that `schema` accepts. Anything else is `malformed`, with a sentence naming
 * the first field at fault, or `what` when the fault is the whole body, such as a body nested too
 * deep to check. `reader` names who does not know a field, such as `the Hub`.
 */
export function readBody<T>(
  text: string,
  schema: z.ZodType<T>,
  what: string,
  reader: string,
): ReadBody<T> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { detail: 'The body is not JSON.', kind: 'malformed' };
  }
  let parsed;
  try {
    parsed = schema.safeParse(body);
  } catch {
    // A check can throw, as zod's JSON check does past the stack's depth.
    return { detail: `${what} is missing or not valid.`, kind: 'malformed' };
  }
  if (parsed.success) {
    return { kind: 'read', value: parsed.data };
  }
  const [issue] = parsed.error.issues;
  const path = issue?.path ?? [];
  const field = path.length === 0 ? what : `\`${fieldName(path)}\``;
  const detail =
    issue?.code === 'unrecognized_keys'
      ? `${field} holds a field ${reader} does not know.`
      : `${field} is missing or not valid.`;
  return { detail, kind: 'malformed' };
}
