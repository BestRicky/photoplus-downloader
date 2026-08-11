import { constants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  realpath,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function assertContained(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);

  if (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  ) {
    return;
  }

  throw new Error("Refusing to access a path outside the output directory");
}

function assertSafeSegment(segment: string): void {
  if (
    segment === "" ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\0") ||
    segment.includes("/") ||
    segment.includes("\\")
  ) {
    throw new Error("Refusing an unsafe output path segment");
  }
}

function assertRegular(stats: Stats, context: string, maximumLinks = 1): void {
  if (
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    stats.nlink < 1 ||
    stats.nlink > maximumLinks
  ) {
    throw new Error(`${context} must be a regular, unlinked file`);
  }

  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(`${context} must be owned by the current user`);
  }
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export async function assertPathMatchesOpenedFile(
  filePath: string,
  openedStats: Stats,
): Promise<void> {
  const current = await lstat(filePath);

  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    !sameFile(current, openedStats)
  ) {
    throw new Error("Managed file changed while it was being processed");
  }
}

export interface SafeOutputLayout {
  managedDirectory: string;
  outputRoot: string;
  publicationDirectory: string;
  temporaryDirectory: string;
}

async function assertTrustedDirectoryAncestry(
  outputRoot: string,
  requireOutputOwnership = true,
): Promise<void> {
  const currentUid =
    typeof process.getuid === "function" ? process.getuid() : undefined;
  let current = outputRoot;

  while (true) {
    const linkStats = await lstat(current);

    if (!linkStats.isDirectory() || linkStats.isSymbolicLink()) {
      throw new Error(
        "Output ancestry contains a symbolic link or non-directory",
      );
    }

    const handle = await open(
      current,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
      const stats = await handle.stat();
      const sticky = (stats.mode & 0o1000) !== 0;
      const writableByOthers = (stats.mode & 0o022) !== 0;
      const trustedStickyOwner =
        currentUid === undefined || stats.uid === currentUid || stats.uid === 0;

      if (!stats.isDirectory()) {
        throw new Error("Output ancestry contains a non-directory");
      }

      if (writableByOthers && (!sticky || !trustedStickyOwner)) {
        throw new Error(
          "Output ancestry contains a replaceable group- or world-writable directory",
        );
      }

      if (
        requireOutputOwnership &&
        current === outputRoot &&
        currentUid !== undefined &&
        stats.uid !== currentUid &&
        !(sticky && stats.uid === 0)
      ) {
        throw new Error("Output root is not owned by a trusted local user");
      }
    } finally {
      await handle.close();
    }

    const parent = path.dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }
}

export async function ensureDirectoryChain(
  outputRoot: string,
  segments: readonly string[],
): Promise<string> {
  let current = outputRoot;

  for (const segment of segments) {
    assertSafeSegment(segment);
    const candidate = path.join(current, segment);
    assertContained(outputRoot, candidate);

    try {
      await mkdir(candidate, { mode: DIRECTORY_MODE });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) {
        throw error;
      }
    }

    const linkStats = await lstat(candidate);

    if (!linkStats.isDirectory() || linkStats.isSymbolicLink()) {
      throw new Error(
        `Refusing symbolic link or non-directory in output path: ${segment}`,
      );
    }

    const handle = await open(
      candidate,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
      const stats = await handle.stat();
      const currentUid = process.getuid?.();

      if (!stats.isDirectory()) {
        throw new Error(`Output path component is not a directory: ${segment}`);
      }

      if (currentUid !== undefined && stats.uid !== currentUid) {
        throw new Error(
          `Output path component is not owned by the current user: ${segment}`,
        );
      }

      await handle.chmod(DIRECTORY_MODE);
    } finally {
      await handle.close();
    }

    const resolved = await realpath(candidate);
    assertContained(outputRoot, resolved);
    current = resolved;
  }

  return current;
}

export async function resolveContainedExistingFile(
  outputRoot: string,
  relativePath: string,
): Promise<string> {
  const candidate = path.resolve(outputRoot, relativePath);
  const relative = path.relative(outputRoot, candidate);

  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Refusing a file outside the output directory");
  }

  const segments = relative.split(path.sep);
  const filename = segments.pop();

  if (!filename) {
    throw new Error("Managed file has no filename");
  }

  let current = outputRoot;

  for (const segment of segments) {
    assertSafeSegment(segment);
    const directory = path.join(current, segment);
    const linkStats = await lstat(directory);

    if (!linkStats.isDirectory() || linkStats.isSymbolicLink()) {
      throw new Error("Refusing a symbolic-link output parent");
    }

    const handle = await open(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
      if (!(await handle.stat()).isDirectory()) {
        throw new Error("Output parent is not a directory");
      }
    } finally {
      await handle.close();
    }

    current = await realpath(directory);
    assertContained(outputRoot, current);
  }

  return path.join(current, filename);
}

export async function prepareSafeOutput(
  outputDirectory: string,
): Promise<SafeOutputLayout> {
  const requestedRoot = path.resolve(outputDirectory);
  const missingSegments: string[] = [];
  let existingAncestor = requestedRoot;

  while (true) {
    try {
      await lstat(existingAncestor);
      break;
    } catch (error) {
      if (!hasCode(error, "ENOENT")) {
        throw error;
      }

      const parent = path.dirname(existingAncestor);

      if (parent === existingAncestor) {
        throw new Error("Could not resolve an existing output ancestor");
      }

      missingSegments.unshift(path.basename(existingAncestor));
      existingAncestor = parent;
    }
  }

  const existingRoot = await realpath(existingAncestor);
  await assertTrustedDirectoryAncestry(existingRoot, false);
  const outputRoot =
    missingSegments.length === 0
      ? existingRoot
      : await ensureDirectoryChain(existingRoot, missingSegments);
  await assertTrustedDirectoryAncestry(outputRoot);

  const managedDirectory = await ensureDirectoryChain(outputRoot, [
    ".photoplus",
  ]);
  const temporaryDirectory = await ensureDirectoryChain(outputRoot, [
    ".photoplus",
    "tmp",
  ]);
  const publicationDirectory = await ensureDirectoryChain(outputRoot, [
    ".photoplus",
    "publish",
  ]);

  return {
    managedDirectory,
    outputRoot,
    publicationDirectory,
    temporaryDirectory,
  };
}

async function openExistingRegularFileWithFlags(
  filePath: string,
  flags: number,
  maximumLinks = 1,
): Promise<FileHandle> {
  const handle = await open(filePath, flags | constants.O_NOFOLLOW);

  try {
    assertRegular(await handle.stat(), "Managed file", maximumLinks);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function openExistingRegularFile(
  filePath: string,
): Promise<FileHandle> {
  return openExistingRegularFileWithFlags(filePath, constants.O_RDWR);
}

export async function openExistingRegularReadOnlyFile(
  filePath: string,
): Promise<FileHandle> {
  return openExistingRegularFileWithFlags(filePath, constants.O_RDONLY);
}

export async function openExistingRegularReadOnlyFileAllowingTwoLinks(
  filePath: string,
): Promise<FileHandle> {
  return openExistingRegularFileWithFlags(filePath, constants.O_RDONLY, 2);
}

export async function inspectSafeOutput(outputDirectory: string): Promise<{
  databasePath: string;
  outputRoot: string;
}> {
  const outputRoot = await realpath(path.resolve(outputDirectory));
  await assertTrustedDirectoryAncestry(outputRoot);
  const managedPath = path.join(outputRoot, ".photoplus");
  const linkStats = await lstat(managedPath);

  if (!linkStats.isDirectory() || linkStats.isSymbolicLink()) {
    throw new Error("Refusing a symbolic-link managed directory");
  }

  const directoryHandle = await open(
    managedPath,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );

  try {
    if (!(await directoryHandle.stat()).isDirectory()) {
      throw new Error("Managed output path is not a directory");
    }
  } finally {
    await directoryHandle.close();
  }

  const managedDirectory = await realpath(managedPath);
  assertContained(outputRoot, managedDirectory);
  const databasePath = path.join(managedDirectory, "manifest.sqlite");

  for (const candidate of [
    databasePath,
    `${databasePath}-journal`,
    `${databasePath}-shm`,
    `${databasePath}-wal`,
  ]) {
    try {
      const handle = await openExistingRegularReadOnlyFile(candidate);
      await handle.close();
    } catch (error) {
      if (candidate !== databasePath && hasCode(error, "ENOENT")) {
        continue;
      }

      throw error;
    }
  }

  return { databasePath, outputRoot };
}

export async function createExclusiveRegularFile(
  filePath: string,
): Promise<FileHandle> {
  const handle = await open(
    filePath,
    constants.O_RDWR |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    FILE_MODE,
  );

  try {
    assertRegular(await handle.stat(), "Managed file");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function prepareRegularDatabaseFile(
  databasePath: string,
): Promise<void> {
  let handle: FileHandle;

  try {
    handle = await createExclusiveRegularFile(databasePath);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) {
      throw error;
    }

    handle = await openExistingRegularFile(databasePath);
  }

  await handle.close();

  for (const suffix of ["-journal", "-shm", "-wal"]) {
    const sidecar = `${databasePath}${suffix}`;

    try {
      const sidecarHandle = await openExistingRegularFile(sidecar);
      await sidecarHandle.close();
    } catch (error) {
      if (!hasCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
}

export async function removeOpenedRegularFile(
  filePath: string,
  openedStats: Stats,
): Promise<void> {
  const current = await lstat(filePath);

  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    !sameFile(current, openedStats)
  ) {
    throw new Error("Managed file changed before it could be removed");
  }

  await unlink(filePath);
}

export async function removeRegularFileIfPresent(
  filePath: string,
): Promise<boolean> {
  let handle: FileHandle;

  try {
    handle = await openExistingRegularFile(filePath);
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return false;
    }

    throw error;
  }

  const stats = await handle.stat();
  await handle.close();
  await removeOpenedRegularFile(filePath, stats);
  return true;
}

export function isMissingFileError(error: unknown): boolean {
  return hasCode(error, "ENOENT");
}
