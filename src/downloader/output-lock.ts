import { realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { prepareRegularDatabaseFile } from "./safe-output.js";

export interface OutputLock {
  release(): Promise<void>;
}

const heldLockPaths = new Set<string>();

function lockInUseError(lockPath: string): Error {
  return new Error(
    `Another downloader is using this output directory. The lock is ${lockPath}.`,
  );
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
  const lockPath = path.join(
    realpathSync(managedDirectory),
    "download-lock.sqlite",
  );

  if (heldLockPaths.has(lockPath)) {
    throw lockInUseError(lockPath);
  }

  heldLockPaths.add(lockPath);
  let database: DatabaseSync | undefined;

  try {
    await prepareRegularDatabaseFile(lockPath);
    database = new DatabaseSync(lockPath);
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
  } catch (error) {
    try {
      database?.close();
    } finally {
      heldLockPaths.delete(lockPath);
    }

    if (isBusyDatabase(error)) {
      throw lockInUseError(lockPath);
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
        try {
          database.close();
        } finally {
          heldLockPaths.delete(lockPath);
        }
      }
    },
  };
}
