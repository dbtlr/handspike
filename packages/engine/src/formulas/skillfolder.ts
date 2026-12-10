import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { hashFiles } from '../capture/files.js';
import { resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { changeablePath, childPath } from '../executor/path.js';
import type { Drift, Formula, FormulaContext } from '../formula/formula.js';
import { SKILL_MARKER, withoutMarker } from '../harness/adapter.js';
import { everySkillsDir, harnessSkillsDirs } from './skilldirs.js';

/** A skill's name: one folder name, so it never holds a slash or starts with a dot. */
export const skillName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

/** The harness skills folder that holds `dir` as the folder of skill `name`, if one does. */
const rootOf = (inputs: { dir: string; name: string }): string | undefined =>
  harnessSkillsDirs.find((root) => childPath(root, inputs.name) === inputs.dir);

const folderInputs = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('present'),
      dir: z.string(),
      name: skillName,
      /**
       * Every file of the skill, by path inside the folder, as base64 so it crosses SSH intact.
       * Never handspike's marker, which apply writes and the folder's files leave out.
       */
      files: z
        .record(z.string(), z.string())
        .refine((files) => !Object.hasOwn(files, SKILL_MARKER), `holds ${SKILL_MARKER}`),
    }),
    z.strictObject({ state: z.literal('absent'), dir: z.string(), name: skillName }),
  ])
  .refine((inputs) => rootOf(inputs) !== undefined, {
    message: 'is not the folder of the named skill in a harness skills folder',
    path: ['dir'],
  });

export type SkillFolderInputs = z.infer<typeof folderInputs>;

/** The recorded form of a folder that is there (ADR-0032): the hash of its files, never the files. */
const folderRecorded = z
  .strictObject({
    state: z.literal('present'),
    dir: z.string(),
    name: skillName,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((recorded) => rootOf(recorded) !== undefined, {
    message: 'is not the folder of the named skill in a harness skills folder',
    path: ['dir'],
  });

/** What is at the folder. */
export type SkillFolderFound =
  | { kind: 'absent' }
  | { kind: 'folder'; managed: boolean; sha256: string };

/** The text of the marker file handspike writes into every skill folder it installs (ADR-0027). */
const markerText =
  'Installed by handspike from agents/skills. handspike removes this folder once no skill there applies.\n';

/** True when `real` is a skills folder or lies inside one, so another operation owns what it names. */
async function inSkillsFolder(executor: Executor, real: string): Promise<boolean> {
  for (const known of everySkillsDir) {
    const folder = await executor.physicalPath(resolvePath(executor, known));
    if (real === folder || real.startsWith(`${folder}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Every entry below a folder, by path inside it, with the marker left out. A file is its bytes;
 * a link or anything else is a text that names it, so a folder holding one never equals a copy.
 */
export async function readFolder(
  executor: Executor,
  root: string,
): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const walk = async (path: string, prefix: string): Promise<void> => {
    for (const name of (await executor.list(path)) ?? []) {
      const child = childPath(path, name);
      const relative = prefix === '' ? name : `${prefix}/${name}`;
      const info = await executor.stat(child);
      if (info?.type === 'directory') {
        await walk(child, relative);
      } else if (info?.type === 'file') {
        files.set(relative, (await executor.readFile(child)) ?? new Uint8Array());
      } else if (info !== null) {
        files.set(relative, new TextEncoder().encode(`\0${info.type}:${info.linkTarget ?? ''}`));
      }
    }
  };
  await walk(root, '');
  return withoutMarker(files);
}

const wantedFiles = (files: Record<string, string>): Map<string, Uint8Array> =>
  new Map(Object.entries(files).map(([path, data]) => [path, Buffer.from(data, 'base64')]));

/**
 * One skill folder handspike owns in a harness's skills folder (ADR-0018, ADR-0023, ADR-0027).
 * The folder is the named skill's in a harness's own skills folder, and nowhere else.
 * Present: the folder holds exactly the files, plus handspike's marker; it is staged beside the
 * target, the target is backed up, and the staging folder is moved in. Absent: a folder with the
 * marker is backed up and removed. A harness skills folder that is a link to another skills
 * folder, and a symbolic link into a skills folder, whose own operation would then name the same
 * folder, and a link or a folder without the marker when it should go, are shapes it does not
 * know, and fail untouched.
 */
export const skillsFolder: Formula<SkillFolderInputs, SkillFolderFound> = {
  name: 'skills.folder',
  version: 3,
  privilege: 'user',
  inputs: folderInputs,
  subject: (inputs) => inputs.dir,
  describe: (inputs) =>
    inputs.state === 'present'
      ? `install skill ${inputs.name} into ${inputs.dir}`
      : `remove skill ${inputs.name} from ${inputs.dir}`,
  async probe(ctx, inputs) {
    const { executor } = ctx;
    // One folder on disk under two harnesses' ids would let one operation undo the other's. The
    // harness whose skills folder is that folder itself keeps it; one that reaches it through a
    // link is refused, and when both do, as two links to a folder elsewhere, both are.
    const root = rootOf(inputs)!;
    const rootPath = resolvePath(executor, root);
    const rootReal = await executor.physicalPath(rootPath, { follow: true });
    const linked = (await executor.physicalPath(rootPath)) !== rootReal;
    for (const other of everySkillsDir.filter((dir) => dir !== root)) {
      const otherPath = resolvePath(executor, other);
      if (
        (await executor.physicalPath(otherPath)) === rootReal ||
        (linked && (await executor.physicalPath(otherPath, { follow: true })) === rootReal)
      ) {
        return {
          known: false,
          reason: `${root} is ${other} on disk, which holds the skill under its own id`,
          findings: { dir: inputs.dir, root, resolvesTo: rootReal },
        };
      }
    }
    const path = resolvePath(executor, inputs.dir);
    const info = await executor.stat(path);
    if (info === null) {
      return { known: true, found: { kind: 'absent' } };
    }
    const findings = { dir: inputs.dir, type: info.type, linkTarget: info.linkTarget };
    if (info.type === 'symlink') {
      const real = await executor.physicalPath(path, { follow: true });
      if (await inSkillsFolder(executor, real)) {
        return {
          known: false,
          reason: `${inputs.dir} is a symbolic link into a skills folder, which holds the skill under its own id`,
          findings: { ...findings, resolvesTo: real },
        };
      }
      if (inputs.state === 'absent') {
        return {
          known: false,
          reason: `${inputs.dir} is a symbolic link, which handspike did not install`,
          findings,
        };
      }
      // A link elsewhere is replaced by the folder; what it points at is not touched.
      return { known: true, found: { kind: 'folder', managed: false, sha256: '' } };
    }
    if (info.type !== 'directory') {
      return {
        known: false,
        reason: `a ${info.type} is at ${inputs.dir}, not a folder`,
        findings,
      };
    }
    // The marker is a file handspike wrote: a folder or a link of that name is someone else's.
    const managed = (await executor.stat(childPath(path, SKILL_MARKER)))?.type === 'file';
    if (inputs.state === 'absent' && !managed) {
      return {
        known: false,
        reason: `${inputs.dir} has no handspike marker, so handspike did not install it`,
        findings,
      };
    }
    const sha256 = hashFiles(await readFolder(executor, path));
    return { known: true, found: { kind: 'folder', managed, sha256 } };
  },
  check: (inputs, found) =>
    inputs.state === 'absent'
      ? found.kind === 'absent'
      : found.kind === 'folder' &&
        found.managed &&
        found.sha256 === hashFiles(wantedFiles(inputs.files)),
  // A removal retires the folder. The probe reads the folder alone, so it is handed no files.
  drift: {
    recorded: folderRecorded,
    record: (inputs) =>
      inputs.state === 'absent'
        ? null
        : {
            state: 'present' as const,
            dir: inputs.dir,
            name: inputs.name,
            sha256: hashFiles(wantedFiles(inputs.files)),
          },
    probe: (ctx, recorded) =>
      skillsFolder.probe(ctx, {
        state: 'present',
        dir: recorded.dir,
        name: recorded.name,
        files: {},
      }),
    holds: (recorded, found) =>
      found.kind === 'folder' && found.managed && found.sha256 === recorded.sha256,
  } satisfies Drift<SkillFolderInputs, SkillFolderFound, z.infer<typeof folderRecorded>>,
  async apply(ctx, inputs) {
    // The root rejects here, so the staging suffix never names an entry at the top of the filesystem.
    const dir = changeablePath(resolvePath(ctx.executor, inputs.dir));
    if (inputs.state === 'absent') {
      const saved = await ctx.backup(dir);
      await ctx.executor.remove(dir);
      return { ok: true, detail: saved === null ? 'removed' : `removed; backup in ${saved}` };
    }
    return installFolder(ctx, dir, inputs.files);
  },
};

/**
 * Writes the files into a staging folder beside the target, then moves it into place. Every file's
 * path is checked before anything is backed up or written, so a bad name fails with nothing
 * changed, and a write or move that fails removes the staging folder.
 */
async function installFolder(
  ctx: FormulaContext,
  dir: string,
  files: Record<string, string>,
): Promise<{ ok: true; detail: string }> {
  const staging = `${dir}.handspike-${randomBytes(4).toString('hex')}`;
  const writes: [string, Uint8Array][] = [
    ...Object.entries(files).map(([name, data]): [string, Uint8Array] => [
      childPath(staging, name),
      Buffer.from(data, 'base64'),
    ]),
    [childPath(staging, SKILL_MARKER), Buffer.from(markerText)],
  ];
  const saved = await ctx.backup(dir);
  try {
    for (const [path, content] of writes) {
      await ctx.executor.writeFile(path, content, 0o644);
    }
    await ctx.executor.move(staging, dir);
  } catch (error) {
    // The failure is reported as its own error; a cleanup that fails too is named after it.
    const message = error instanceof Error ? error.message : String(error);
    await ctx.executor.remove(staging).catch((cleanup: unknown) => {
      throw new Error(
        `${message}; the staging folder ${staging} could not be removed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`,
        { cause: error },
      );
    });
    throw error;
  }
  return {
    ok: true,
    detail: `${Object.keys(files).length} files${saved === null ? '' : `; backup in ${saved}`}`,
  };
}
