import { constants } from "fs";
import { access, stat, type FileHandle } from "fs/promises";

export interface ValidatedFile {
  filePath: string;
  sizeBytes: number;
}

/**
 * Verifies that `filePath` exists, is a regular readable file, and is non-empty.
 */
export async function validateUploadFile(filePath: string): Promise<ValidatedFile> {
  let stats;
  try {
    stats = await stat(filePath);
  } catch (err) {
    const code = err instanceof Error && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
    if (code === "ENOENT") {
      throw new Error(`File not found: ${filePath}`);
    }
    throw new Error(`Unable to stat file "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!stats.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }

  if (stats.size <= 0) {
    throw new Error(`File is empty (0 bytes): ${filePath}`);
  }

  try {
    await access(filePath, constants.R_OK);
  } catch (err) {
    throw new Error(`File is not readable: ${filePath} (${err instanceof Error ? err.message : String(err)})`);
  }

  return {
    filePath,
    sizeBytes: stats.size,
  };
}

/**
 * Reads up to `length` bytes from `fileHandle` starting at `offset`, looping to handle POSIX short reads.
 */
export async function readFileChunk(fileHandle: FileHandle, offset: number, length: number): Promise<Buffer> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(`Invalid chunk offset: ${offset}`);
  }
  if (!Number.isSafeInteger(length) || length <= 0) {
    throw new Error(`Invalid chunk length: ${length}`);
  }

  const buffer = Buffer.alloc(length);
  let totalRead = 0;

  while (totalRead < length) {
    const { bytesRead } = await fileHandle.read(buffer, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead === 0) {
      break;
    }
    totalRead += bytesRead;
  }

  if (totalRead === 0) {
    throw new Error(`Unexpected EOF while reading file at offset ${offset}`);
  }

  return totalRead < length ? buffer.subarray(0, totalRead) : buffer;
}
