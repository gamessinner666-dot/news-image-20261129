import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_BYTES = 1048576; // 1 MiB
const EXPECTED_WIDTH = 1024;
const EXPECTED_HEIGHT = 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validatePngStructure(data: Buffer): { width: number; height: number; chunks: number } {
  if (data.length === 0 || data.length > MAX_BYTES) {
    throw new Error(`Invalid PNG byte length: ${data.length} (must be 1..${MAX_BYTES})`);
  }
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Missing or corrupt 8-byte PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let chunks = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset < data.length) {
    if (offset + 12 > data.length) {
      throw new Error(`Truncated PNG chunk header at byte offset ${offset}`);
    }
    const len = data.readUInt32BE(offset);
    const type = data.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;

    if (crcEnd > data.length) {
      throw new Error(`Truncated PNG chunk "${type}" extending past EOF`);
    }

    const expectedCrc = data.readUInt32BE(dataEnd);
    const actualCrc = crc32(data.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `CRC-32 mismatch on chunk "${type}": expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`
      );
    }

    if (chunks === 0) {
      if (type !== 'IHDR' || len !== 13) {
        throw new Error(`First chunk must be 13-byte IHDR, got "${type}" (${len} bytes)`);
      }
      width = data.readUInt32BE(dataStart);
      height = data.readUInt32BE(dataStart + 4);
      const bitDepth = data[dataStart + 8];
      const colorType = data[dataStart + 9];
      if (![1, 2, 4, 8, 16].includes(bitDepth) || ![0, 2, 3, 4, 6].includes(colorType)) {
        throw new Error(`Unsupported IHDR bitDepth=${bitDepth}, colorType=${colorType}`);
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      sawIdat = true;
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error(`IEND chunk must have 0 length, got ${len}`);
      sawIend = true;
      offset = crcEnd;
      chunks++;
      break;
    }

    offset = crcEnd;
    chunks++;
  }

  if (!sawIhdr || !sawIdat || !sawIend) {
    throw new Error(`Incomplete PNG stream (IHDR=${sawIhdr}, IDAT=${sawIdat}, IEND=${sawIend})`);
  }
  if (offset !== data.length) {
    throw new Error(`Trailing ${data.length - offset} bytes after IEND chunk`);
  }
  if (width !== EXPECTED_WIDTH || height !== EXPECTED_HEIGHT) {
    throw new Error(`Unexpected dimensions ${width}x${height} (expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT})`);
  }

  return { width, height, chunks };
}

function main(): void {
  const sourcePath = path.join(import.meta.dirname, 'entry.png');
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const targetPath = path.join(outDir, 'entry.png');

  const pngBytes = fs.readFileSync(sourcePath);
  const info = validatePngStructure(pngBytes);

  fs.mkdirSync(outDir, { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, pngBytes, { mode: 0o644 });
  fs.renameSync(tempPath, targetPath);

  const writtenBytes = fs.readFileSync(targetPath);
  if (!writtenBytes.equals(pngBytes)) {
    throw new Error('Output verification failed: written bytes differ from source PNG');
  }

  const sha256 = crypto.createHash('sha256').update(writtenBytes).digest('hex');
  console.log(
    `Wrote ${targetPath} (${info.width}x${info.height}, ${writtenBytes.length} bytes, ${info.chunks} CRC-verified chunks, sha256=${sha256})`
  );
}

main();
