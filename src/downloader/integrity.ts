import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

export async function sha256Handle(
  handle: FileHandle,
  sizeBytes: number,
): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1_024 * 1_024);
  let position = 0;

  while (position < sizeBytes) {
    const length = Math.min(buffer.byteLength, sizeBytes - position);
    const { bytesRead } = await handle.read(buffer, 0, length, position);

    if (bytesRead === 0) {
      throw new Error("Managed file ended while calculating SHA-256");
    }

    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }

  return hash.digest("hex");
}
