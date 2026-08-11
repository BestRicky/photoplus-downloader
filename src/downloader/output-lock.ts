import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { prepareRegularDatabaseFile } from "./safe-output.js";

export interface OutputLock {
  release(): Promise<void>;
}

function isBusyDatabase(error: unknown): boolean {
  return (
    error instanceof Error &&
    /database is (?:busy|locked)|SQLITE_BUSY/iu.test(error.message)
  );
}

export async function acquireOutputLock(
  managedDirectory: string,
): Promise<OutputLock> {
  const lockPath = path.join(managedDirectory, "download-lock.sqlite");
  await prepareRegularDatabaseFile(lockPath);
  const database = new DatabaseSync(lockPath);

  try {
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
  } catch (error) {
    database.close();

    if (isBusyDatabase(error)) {
      throw new Error(
        `Another downloader is using this output directory. The lock is ${lockPath}.`,
      );
    }

    throw error;
  }

  let released = false;

  return {
    async release() {
      if (released) {
        return;
      }

      released = true;

      try {
        database.exec("ROLLBACK;");
      } finally {
        database.close();
      }
    },
  };
}
