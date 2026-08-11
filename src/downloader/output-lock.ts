import type { FileHandle } from "node:fs/promises";
import { open, unlink } from "node:fs/promises";
import path from "node:path";

export interface OutputLock {
  release(): Promise<void>;
}

export async function acquireOutputLock(
  outputRoot: string,
): Promise<OutputLock> {
  const lockPath = path.join(outputRoot, ".photoplus", "download.lock");
  let handle: FileHandle;

  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(
        `Another downloader may be using this output directory. Remove ${lockPath} only after confirming no downloader is running.`,
      );
    }

    throw error;
  }

  await handle.writeFile(
    JSON.stringify({ createdAt: new Date().toISOString(), pid: process.pid }),
    "utf8",
  );
  await handle.sync();
  let released = false;

  return {
    async release() {
      if (released) {
        return;
      }

      released = true;
      await handle.close();
      await unlink(lockPath).catch((error: unknown) => {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )) {
          throw error;
        }
      });
    },
  };
}
