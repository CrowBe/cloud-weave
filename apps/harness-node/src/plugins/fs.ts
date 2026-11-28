import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { outputLimit } from "./process.js";

function contained(root: string, target: string) {
  const remainder = relative(root, target);
  if (remainder === ".." || remainder.startsWith(`..${sep}`) || isAbsolute(remainder)) throw new Error("Path is outside the allowed root");
  return target;
}

const pathArgument = z.string().min(1).max(4096);
const readInput = z.strictObject({ path: pathArgument });
const writeInput = readInput.extend({ content: z.string().max(outputLimit) });
const noFollow = constants.O_NOFOLLOW ?? 0;
const nonBlock = constants.O_NONBLOCK ?? 0;

export class FileSystemPlugin {
  private constructor(readonly root: string) {}

  static async create(root: string) {
    const canonical = await realpath(root);
    if (!(await stat(canonical)).isDirectory()) throw new Error("Allowed root must be a directory");
    return new FileSystemPlugin(canonical);
  }

  private async path(input: string, create = false) {
    const target = contained(this.root, resolve(this.root, input));
    if (!create) return contained(this.root, await realpath(target));
    try {
      await lstat(target);
    } catch (error) {
      if (!z.object({ code: z.literal("ENOENT") }).safeParse(error).success) throw error;
      const parent = contained(this.root, await realpath(dirname(target)));
      return contained(this.root, resolve(parent, basename(target)));
    }
    return contained(this.root, await realpath(target));
  }

  private async file(handle: FileHandle, target: string) {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error("Path must refer to a regular file");
    const actual = await realpath(process.platform === "linux" ? `/proc/self/fd/${handle.fd}` : target);
    contained(this.root, actual);
    return metadata;
  }

  async invoke(name: string, input: unknown, signal?: AbortSignal) {
    const { path } = name === "fs.write" ? writeInput.parse(input) : readInput.parse(input);
    const target = await this.path(path, name === "fs.write");
    signal?.throwIfAborted();
    if (name === "fs.stat") {
      const info = await stat(target);
      return { size: info.size, directory: info.isDirectory(), modifiedAtMs: info.mtimeMs };
    }
    if (name === "fs.list") {
      const entries = await readdir(target, { withFileTypes: true });
      return entries.slice(0, 1000).map((entry) => ({ name: entry.name, directory: entry.isDirectory(), symlink: entry.isSymbolicLink() }));
    }
    if (name === "fs.read") {
      const handle = await open(target, constants.O_RDONLY | noFollow | nonBlock);
      try {
        const info = await this.file(handle, target);
        if (info.size > outputLimit) throw new Error("File exceeds the read limit");
        const buffer = Buffer.alloc(outputLimit + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > outputLimit) throw new Error("File exceeds the read limit");
        return { content: buffer.subarray(0, bytesRead).toString("utf8"), bytesRead };
      } finally {
        await handle.close();
      }
    }
    if (name === "fs.write") {
      const content = Buffer.from(writeInput.parse(input).content, "utf8");
      if (content.length > outputLimit) throw new Error("File exceeds the write limit");
      await this.replaceFile(target, content, signal);
      return { path: relative(this.root, target), bytesWritten: content.length };
    }
    throw new Error("Unknown filesystem tool");
  }

  private async replaceFile(target: string, content: Buffer, signal?: AbortSignal) {
    const parent = dirname(target);
    const directory = process.platform === "linux"
      ? await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | noFollow) : undefined;
    const anchor = directory ? `/proc/self/fd/${directory.fd}` : parent;
    const actual = resolve(anchor, basename(target));
    const temporary = resolve(anchor, `.cloud-weave-${randomUUID()}.tmp`);
    try {
      contained(this.root, await realpath(anchor));
      const metadata = await lstat(actual).catch((error: unknown) => {
        if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) return undefined;
        throw error;
      });
      if (metadata && !metadata.isFile()) throw new Error("Path must refer to a regular file");
      const handle = await open(temporary, "wx", metadata ? metadata.mode & 0o777 : 0o600);
      try {
        await handle.writeFile(content, { signal });
        await handle.sync();
      } finally {
        await handle.close();
      }
      contained(this.root, await realpath(anchor));
      signal?.throwIfAborted();
      await rename(temporary, actual);
    } finally {
      try {
        await rm(temporary, { force: true });
      } finally {
        await directory?.close();
      }
    }
  }

}
