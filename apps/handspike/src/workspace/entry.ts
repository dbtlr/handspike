import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isMap, isSeq, parseDocument } from 'yaml';
import type { Document, YAMLMap } from 'yaml';

const path = (repo: string) => join(repo, 'layers', 'base', 'workspaces.yaml');

async function load(repo: string): Promise<Document> {
  return parseDocument(existsSync(path(repo)) ? await readFile(path(repo), 'utf8') : '');
}

function find(doc: Document, name: string): YAMLMap | undefined {
  const repos = doc.get('repos');
  if (!isSeq(repos)) {
    return undefined;
  }
  return repos.items.find((item): item is YAMLMap => isMap(item) && item.get('name') === name);
}

/** The workspace's entry in the base layer, which is where handspike declares the workspaces it creates (ADR-0015). */
export async function declaredEntry(
  repo: string,
  name: string,
): Promise<{ remote: string | null } | undefined> {
  const entry = find(await load(repo), name);
  if (entry === undefined) {
    return undefined;
  }
  const remote = entry.get('remote');
  return { remote: typeof remote === 'string' ? remote : null };
}

/** Fields a new entry records only when they differ from the schema defaults. */
export type EntryFields = {
  branch?: string | undefined;
  /** Written only as `trust: false`. */
  trust?: boolean | undefined;
};

/**
 * Adds the workspace to layers/base/workspaces.yaml, or sets the remote of its entry. Keeps
 * comments and layout. `fields` apply to a new entry only.
 */
export async function declareWorkspace(
  repo: string,
  name: string,
  remote: string | null,
  fields: EntryFields = {},
): Promise<void> {
  const doc = await load(repo);
  const entry = find(doc, name);
  if (entry !== undefined) {
    entry.set('remote', remote);
  } else {
    const node = doc.createNode({
      name,
      remote,
      ...(fields.branch === undefined ? {} : { branch: fields.branch }),
      ...(fields.trust === false ? { trust: false } : {}),
    });
    node.flow = true;
    if (isSeq(doc.get('repos'))) {
      doc.addIn(['repos'], node);
    } else {
      doc.set('repos', doc.createNode([node]));
    }
  }
  await mkdir(dirname(path(repo)), { recursive: true });
  await writeFile(path(repo), doc.toString());
}
