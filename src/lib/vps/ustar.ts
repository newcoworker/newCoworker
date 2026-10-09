/**
 * POSIX ustar writer.
 *
 * Admin VPS redeploys pack a service tree inside the Vercel function and
 * stream it over SSH. The nodejs24.x runtime has no `tar` binary, so
 * `spawn tar ENOENT` killed every redeploy. This writer stays inside the
 * process: no child_process, no npm tar package.
 *
 * Long paths use the ustar prefix field (155 bytes) plus the name field
 * (100 bytes). Paths that do not fit are rejected. The archive ends with
 * the two 512-byte zero blocks tar treats as end of archive.
 */

const BLOCK = 512;
const NAME_MAX = 100;
const PREFIX_MAX = 155;

export type UstarEntry = {
  /** Archive member path, `/` separators, no leading slash. */
  path: string;
  /** Permission bits. File-type bits, if present, are masked off. */
  mode: number;
  /** File bytes. Omit for a directory. An empty buffer is an empty file. */
  data?: Buffer;
  /**
   * Modification time in seconds. The box copies with `rsync -a`, which
   * skips a file whose size and mtime both match, so a content change has
   * to move mtime or the next redeploy leaves the old bytes in place.
   * Omitted means epoch, for a caller that has no filesystem time.
   */
  mtime?: number;
};

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

/**
 * Split a path into the ustar name and prefix fields.
 *
 * Paths of at most 100 bytes go in the name field. Longer paths split at a
 * `/` so the directory portion fits in the 155-byte prefix and the rest fits
 * in the 100-byte name. The reconstructed path is `prefix + "/" + name`.
 */
function splitUstarPath(archivePath: string): { name: string; prefix: string } {
  if (archivePath.length === 0) {
    throw new Error("tar path is empty");
  }
  if (archivePath.includes("\0")) {
    throw new Error(`tar path contains NUL: ${JSON.stringify(archivePath)}`);
  }
  if (Buffer.byteLength(archivePath, "utf8") <= NAME_MAX) {
    return { name: archivePath, prefix: "" };
  }
  const parts = archivePath.split("/");
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    const name = parts.slice(i).join("/");
    if (
      Buffer.byteLength(prefix, "utf8") <= PREFIX_MAX &&
      Buffer.byteLength(name, "utf8") <= NAME_MAX
    ) {
      return { name, prefix };
    }
  }
  throw new Error(
    `tar path is too long for ustar (max 100-byte name and 155-byte prefix): ${archivePath}`
  );
}

function header(
  name: string,
  prefix: string,
  size: number,
  mode: number,
  mtime: number,
  typeflag: string
): Buffer {
  const buf = Buffer.alloc(BLOCK);
  buf.write(name, 0, "utf8");
  buf.write(prefix, 345, "utf8");
  buf.write(octal(mode & 0o7777, 8), 100, "utf8");
  buf.write(octal(0, 8), 108, "utf8");
  buf.write(octal(0, 8), 116, "utf8");
  buf.write(octal(size, 12), 124, "utf8");
  buf.write(octal(mtime, 12), 136, "utf8");
  buf.write("        ", 148, "ascii");
  buf[156] = typeflag.charCodeAt(0);
  buf.write("ustar\0", 257, "utf8");
  buf.write("00", 263, "utf8");
  let checksum = 0;
  for (const byte of buf) checksum += byte;
  buf.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
  return buf;
}

/**
 * Pack entries into a ustar archive.
 *
 * Entries are sorted by path so the bytes do not depend on directory read
 * order. Directory entries carry no body. File bodies are padded to 512
 * bytes. Two zero blocks end the archive.
 */
export function packUstar(entries: readonly UstarEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  const parts: Buffer[] = [];
  for (const entry of sorted) {
    const { name, prefix } = splitUstarPath(entry.path);
    const isDir = entry.data === undefined;
    const data = entry.data ?? Buffer.alloc(0);
    const mtime = Math.max(0, Math.floor(entry.mtime ?? 0));
    parts.push(
      header(name, prefix, isDir ? 0 : data.length, entry.mode, mtime, isDir ? "5" : "0")
    );
    if (!isDir) {
      parts.push(data);
      const remainder = data.length % BLOCK;
      if (remainder !== 0) parts.push(Buffer.alloc(BLOCK - remainder));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}
