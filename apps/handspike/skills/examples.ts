import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The recipe skill's folder. */
export const skill = join(import.meta.dirname, 'handspike-recipes');

// Each Markdown file of the recipe skill holds one example checkout. A file's caption, a line
// such as `layers/base/files.yaml`: right above a fenced block, gives the block's path in it.

export type Example = { files: Map<string, string>; uncaptioned: number };

export function examplesIn(markdown: string): Example {
  const lines = markdown.split('\n');
  const files = new Map<string, string>();
  let uncaptioned = 0;
  for (let index = 0; index < lines.length; index++) {
    const fence = /^```(\w*)$/.exec(lines[index] ?? '');
    if (fence === null) {
      continue;
    }
    const end = lines.indexOf('```', index + 1);
    const body = lines.slice(index + 1, end).join('\n');
    const caption = /^`([^`]+)`:$/.exec(lines[index - 1] ?? '');
    if (caption?.[1] === undefined) {
      uncaptioned += fence[1] === 'yaml' ? 1 : 0;
    } else {
      if (files.has(caption[1])) {
        throw new Error(`${caption[1]} appears twice`);
      }
      files.set(caption[1], `${body}\n`);
    }
    index = end;
  }
  return { files, uncaptioned };
}

/** The example checkout of `name`, a Markdown file of the recipe skill such as `references/workspaces.md`. */
export function skillExample(name: string): Example {
  return examplesIn(readFileSync(join(skill, name), 'utf8'));
}
