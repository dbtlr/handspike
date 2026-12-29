import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

/** Bits 9 to 55 of a table entry: where a table or a stored cluster starts in the file. */
const OFFSET_MASK = 0x00ff_ffff_ffff_fe00n;
const COMPRESSED = 1n << 62n;
const READS_AS_ZERO = 1n;
const SECTOR = 512;

async function readAt(file: FileHandle, length: number, position: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
  // The last compressed cluster can end before its last sector does.
  return buffer.subarray(0, bytesRead);
}

async function readCluster(file: FileHandle, entry: bigint, clusterBits: number) {
  const size = 2 ** clusterBits;
  if ((entry & COMPRESSED) === 0n) {
    const offset = Number(entry & OFFSET_MASK);
    return offset === 0 || (entry & READS_AS_ZERO) !== 0n ? undefined : readAt(file, size, offset);
  }
  // A compressed entry holds a byte offset, then how many sectors follow the one it starts in.
  const offsetBits = BigInt(62 - (clusterBits - 8));
  const offset = Number(entry & ((1n << offsetBits) - 1n));
  const sectors = Number((entry & (COMPRESSED - 1n)) >> offsetBits) + 1;
  const packed = await readAt(file, sectors * SECTOR - (offset % SECTOR), offset);
  return inflateRawSync(packed, { maxOutputLength: size });
}

/**
 * Write the disk inside a qcow2 file as a raw disk of `diskBytes`, because Tart cannot run
 * qcow2. It covers what a published cloud image uses, a single file with zlib compression, and
 * refuses formats and features it does not know, so the rig needs no QEMU on the Mac. It does not
 * notice a damaged file: the caller checks the content first. Unused space stays a hole.
 */
export async function convertQcow2(
  source: string,
  target: string,
  diskBytes: number,
): Promise<void> {
  await using file = await open(source, 'r');
  const header = await readAt(file, 104, 0);
  const plain =
    header.length === 104 &&
    header.toString('latin1', 0, 4) === 'QFI\u00FB' &&
    header.readUInt32BE(4) === 3 &&
    // No backing file, no encryption, and no feature that changes how to read the file.
    header.readBigUInt64BE(8) === 0n &&
    header.readUInt32BE(32) === 0 &&
    header.readBigUInt64BE(72) === 0n;
  if (!plain) {
    throw new Error(`${source} is not a plain version 3 qcow2 file`);
  }
  const clusterBits = header.readUInt32BE(20);
  const clusterSize = 2 ** clusterBits;
  const imageBytes = Number(header.readBigUInt64BE(24));
  if (imageBytes > diskBytes) {
    throw new Error(`${source} holds a disk larger than ${diskBytes} bytes`);
  }

  await using disk = await open(target, 'wx', 0o600);
  await disk.truncate(diskBytes);
  const l1 = await readAt(file, header.readUInt32BE(36) * 8, Number(header.readBigUInt64BE(40)));
  const perTable = clusterSize / 8;
  // One cluster at a time keeps memory flat, and the whole image takes seconds.
  /* oxlint-disable eslint/no-await-in-loop */
  for (let table = 0; table * 8 < l1.length; table += 1) {
    const tableOffset = Number(l1.readBigUInt64BE(table * 8) & OFFSET_MASK);
    if (tableOffset === 0) {
      continue;
    }
    const l2 = await readAt(file, clusterSize, tableOffset);
    for (let index = 0; index < perTable; index += 1) {
      const position = (table * perTable + index) * clusterSize;
      if (position >= imageBytes) {
        break;
      }
      const data = await readCluster(file, l2.readBigUInt64BE(index * 8), clusterBits);
      if (data !== undefined) {
        await disk.write(data, 0, Math.min(data.length, imageBytes - position), position);
      }
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
}
