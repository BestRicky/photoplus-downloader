import type { Stats } from "node:fs";
import { link, lstat, statfs, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import exifr from "exifr";
import { fileTypeFromBuffer } from "file-type";
import pLimit from "p-limit";

import { chooseCaptureDate } from "../domain/capture-date.js";
import { buildRelativeOutputPath } from "../domain/output-path.js";
import {
  PhotoSourceError,
  type OpenedPhoto,
  type PhotoDescriptor,
  type PhotoSource,
} from "../sources/photo-source.js";
import {
  retrySourceOperation,
  type RetryCoordinator,
} from "../sources/source-retry.js";
import { ManifestStore } from "./manifest.js";
import { sha256Handle } from "./integrity.js";
import { acquireOutputLock } from "./output-lock.js";
import {
  assertPathMatchesOpenedFile,
  createExclusiveRegularFile,
  ensureDirectoryChain,
  isMissingFileError,
  openExistingRegularFile,
  openExistingRegularReadOnlyFile,
  openExistingRegularReadOnlyFileAllowingTwoLinks,
  prepareSafeOutput,
  removeOpenedRegularFile,
  resolveContainedExistingFile,
} from "./safe-output.js";

const MAX_PHOTOS_PER_RUN = 100_000;

export interface DownloadActivityOptions {
  acknowledgeRights: boolean;
  activityNo: number;
  concurrency: number;
  eventTimeZone: string;
  limit?: number | undefined;
  onProgress?: ((progress: DownloadProgress) => void) | undefined;
  outputDirectory: string;
  signal?: AbortSignal | undefined;
}

export interface DownloadProgress {
  completed: number;
  photoId: number;
  status: "downloaded" | "failed" | "skipped";
  total: number;
}

export interface DownloadActivityDependencies {
  source: PhotoSource;
}

export interface DownloadActivityResult {
  bytesDownloaded: number;
  downloaded: number;
  failed: number;
  skipped: number;
  total: number;
}

interface EmbeddedExif {
  CreateDate?: unknown;
  DateTimeOriginal?: unknown;
}

const EXIFR_PHOTO_UPLOAD_PROMPT =
  "https://github.com/MikeKovarik/exifr with this file";
let embeddedExifReadQueue = Promise.resolve();

export async function withoutExifrPhotoUploadPrompt<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const previousRead = embeddedExifReadQueue;
  let releaseRead!: () => void;
  embeddedExifReadQueue = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  await previousRead;

  const originalWarn = console.warn;
  const filteredWarn = (...arguments_: Parameters<typeof console.warn>) => {
    const message = arguments_
      .filter((argument): argument is string => typeof argument === "string")
      .join(" ");

    if (!message.includes(EXIFR_PHOTO_UPLOAD_PROMPT)) {
      originalWarn(...arguments_);
    }
  };
  console.warn = filteredWarn;

  try {
    return await operation();
  } finally {
    if (console.warn === filteredWarn) {
      console.warn = originalWarn;
    }

    releaseRead();
  }
}

async function readEmbeddedExif(filePath: string): Promise<EmbeddedExif> {
  try {
    const embedded = (await withoutExifrPhotoUploadPrompt(() =>
      exifr.parse(filePath, {
        pick: ["DateTimeOriginal", "CreateDate"],
        reviveValues: false,
        translateValues: false,
      }),
    )) as EmbeddedExif | undefined;

    return embedded ?? {};
  } catch {
    return {};
  }
}

function safeErrorMessage(error: unknown): string {
  const original = error instanceof Error ? error.message : String(error);
  let message = original;

  try {
    message = decodeURIComponent(original);
  } catch {
    // Keep malformed percent-encoded text, then apply the conservative filters.
  }

  return message
    .replace(/(?:https?:)?\/\/[^\s"'<>]+/giu, "[redacted-url]")
    .replace(
      /\b(?:sign|signature|token|key)(?:=|%3d)[^&\s]+/giu,
      "[redacted-secret]",
    )
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .slice(0, 500);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function limitBytes(maximumBytes: number, photoId: number): Transform {
  let bytes = 0;

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;

      if (bytes > maximumBytes) {
        callback(
          new PhotoSourceError(
            "invalid-response",
            `Photo ${photoId} exceeded its expected response size`,
          ),
        );
        return;
      }

      callback(null, chunk);
    },
  });
}

function writeToHandle(handle: FileHandle, start: number): Writable {
  let position = start;

  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      void (async () => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let written = 0;

        while (written < buffer.byteLength) {
          const result = await handle.write(
            buffer,
            written,
            buffer.byteLength - written,
            position,
          );

          if (result.bytesWritten === 0) {
            throw new Error("Managed part accepted zero bytes while writing");
          }

          written += result.bytesWritten;
          position += result.bytesWritten;
        }
      })().then(() => callback(), callback);
    },
  });
}

async function transferMissingBytes(
  source: PhotoSource,
  photo: PhotoDescriptor,
  partHandle: FileHandle,
  initialOffset: number,
  coordinator: RetryCoordinator,
  signal: AbortSignal,
): Promise<number> {
  let accountingStart = initialOffset;

  await retrySourceOperation(
    async () => {
      const current = await partHandle.stat();
      let offset = current.size;

      if (offset >= photo.sizeBytes) {
        return;
      }

      const opened = await source.open(photo, offset, signal);
      let rollbackOffset = offset;

      try {
        if (
          !Number.isSafeInteger(opened.totalBytes) ||
          opened.totalBytes !== photo.sizeBytes
        ) {
          throw new PhotoSourceError(
            "invalid-response",
            `Source size changed for photo ${photo.id}`,
          );
        }

        let writeStart: number;

        if (
          offset > 0 &&
          opened.mode === "partial" &&
          opened.startByte === offset
        ) {
          writeStart = offset;
        } else if (opened.mode === "full" && opened.startByte === 0) {
          await partHandle.truncate(0);
          offset = 0;
          rollbackOffset = 0;
          accountingStart = 0;
          writeStart = 0;
        } else {
          throw new PhotoSourceError(
            "invalid-response",
            `Invalid resume response for photo ${photo.id}`,
          );
        }

        await pipeline(
          opened.body,
          limitBytes(photo.sizeBytes - writeStart, photo.id),
          writeToHandle(partHandle, writeStart),
        );
        await partHandle.sync();

        if ((await partHandle.stat()).size > photo.sizeBytes) {
          throw new PhotoSourceError(
            "invalid-response",
            `Photo ${photo.id} exceeded its discovered size`,
          );
        }
      } catch (error) {
        opened.body.destroy();

        const failedSize = (await partHandle.stat()).size;

        if (
          (error instanceof PhotoSourceError &&
            error.code === "invalid-response") ||
          failedSize >= photo.sizeBytes
        ) {
          await partHandle.truncate(rollbackOffset);
        }

        await partHandle.sync().catch(() => undefined);
        throw error;
      }
    },
    coordinator,
    signal,
  );

  return (await partHandle.stat()).size - accountingStart;
}

async function fileTypeFromHandle(handle: FileHandle, size: number) {
  const header = Buffer.alloc(Math.min(size, 4_100));
  const { bytesRead } = await handle.read(header, 0, header.byteLength, 0);

  return fileTypeFromBuffer(header.subarray(0, bytesRead));
}

async function copyHandle(
  source: FileHandle,
  destination: FileHandle,
  sizeBytes: number,
): Promise<void> {
  const buffer = Buffer.allocUnsafe(1_024 * 1_024);
  let position = 0;

  while (position < sizeBytes) {
    const length = Math.min(buffer.byteLength, sizeBytes - position);
    const { bytesRead } = await source.read(buffer, 0, length, position);

    if (bytesRead === 0) {
      throw new Error("Managed part ended while it was being materialized");
    }

    let written = 0;

    while (written < bytesRead) {
      const result = await destination.write(
        buffer,
        written,
        bytesRead - written,
        position + written,
      );

      if (result.bytesWritten === 0) {
        throw new Error("Output file accepted zero bytes while writing");
      }

      written += result.bytesWritten;
    }

    position += bytesRead;
  }
}

async function materializePart(
  partHandle: FileHandle,
  finalPath: string,
  stagingPath: string,
  sizeBytes: number,
  sha256: string,
): Promise<void> {
  let finalStats: Stats | undefined;
  let stagingStats: Stats | undefined;

  try {
    finalStats = await lstat(finalPath);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  try {
    stagingStats = await lstat(stagingPath);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  if (finalStats) {
    if (
      stagingStats &&
      finalStats.isFile() &&
      stagingStats.isFile() &&
      !finalStats.isSymbolicLink() &&
      !stagingStats.isSymbolicLink() &&
      finalStats.dev === stagingStats.dev &&
      finalStats.ino === stagingStats.ino &&
      finalStats.nlink === 2 &&
      stagingStats.nlink === 2
    ) {
      const published =
        await openExistingRegularReadOnlyFileAllowingTwoLinks(finalPath);
      const staged =
        await openExistingRegularReadOnlyFileAllowingTwoLinks(stagingPath);

      try {
        const publishedStats = await published.stat();
        const stagedStats = await staged.stat();

        if (
          publishedStats.dev !== stagedStats.dev ||
          publishedStats.ino !== stagedStats.ino ||
          publishedStats.size !== sizeBytes ||
          (await sha256Handle(published, sizeBytes)) !== sha256
        ) {
          throw new Error("Interrupted output publication failed integrity");
        }

        await staged.close();
        await removeOpenedRegularFile(stagingPath, stagingStats);
      } finally {
        await published.close().catch(() => undefined);
        await staged.close().catch(() => undefined);
      }

      return;
    }

    const existing = await openExistingRegularReadOnlyFile(finalPath);

    try {
      if (
        (await existing.stat()).size !== sizeBytes ||
        (await sha256Handle(existing, sizeBytes)) !== sha256
      ) {
        throw new Error(
          "Refusing to overwrite a different existing output file",
        );
      }
    } finally {
      await existing.close();
    }

    if (stagingStats) {
      const staged = await openExistingRegularFile(stagingPath);
      const openedStats = await staged.stat();
      await staged.close();
      await removeOpenedRegularFile(stagingPath, openedStats);
    }

    return;
  }

  let destination: FileHandle | undefined;
  let published = false;

  try {
    if (stagingStats) {
      destination = await openExistingRegularFile(stagingPath);
      const openedStats = await destination.stat();
      const reusable =
        openedStats.size === sizeBytes &&
        (await sha256Handle(destination, sizeBytes)) === sha256;

      if (!reusable) {
        await destination.close();
        destination = undefined;
        await removeOpenedRegularFile(stagingPath, openedStats);
        destination = await createExclusiveRegularFile(stagingPath);
        await copyHandle(partHandle, destination, sizeBytes);
      }
    } else {
      destination = await createExclusiveRegularFile(stagingPath);
      await copyHandle(partHandle, destination, sizeBytes);
    }

    await destination.sync();
    const completed = await destination.stat();

    if (completed.size !== sizeBytes) {
      throw new Error("Materialized output size mismatch");
    }

    await assertPathMatchesOpenedFile(stagingPath, completed);
    await link(stagingPath, finalPath);
    published = true;
    const final = await lstat(finalPath);

    if (
      !final.isFile() ||
      final.isSymbolicLink() ||
      final.dev !== completed.dev ||
      final.ino !== completed.ino
    ) {
      throw new Error("Atomic output publication changed file identity");
    }

    await destination.close();
    await removeOpenedRegularFile(stagingPath, completed);
  } catch (error) {
    await destination?.close().catch(() => undefined);

    if (!published) {
      try {
        const staged = await openExistingRegularFile(stagingPath);
        const openedStats = await staged.stat();
        await staged.close();
        await removeOpenedRegularFile(stagingPath, openedStats);
      } catch {
        // Preserve the original publication failure.
      }
    }

    throw error;
  }
}

async function completedFileExists(
  outputRoot: string,
  finalPath: string | undefined,
  expectedSize: number,
  expectedSha256: string | undefined,
): Promise<boolean> {
  if (!finalPath || !expectedSha256) {
    return false;
  }

  const candidate = await resolveContainedExistingFile(outputRoot, finalPath);

  try {
    const handle = await openExistingRegularReadOnlyFile(candidate);

    try {
      return (
        (await handle.stat()).size === expectedSize &&
        (await sha256Handle(handle, expectedSize)) === expectedSha256
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }

    throw error;
  }
}

function photoKey(photo: PhotoDescriptor): string {
  return `${photo.albumId}:${photo.id}`;
}

async function resumablePartSize(
  manifest: ManifestStore,
  activityNo: number,
  photo: PhotoDescriptor,
  temporaryDirectory: string,
): Promise<number> {
  const record = manifest.get(activityNo, photo.albumId, photo.id);

  if (
    record?.partSourceHash !== photo.sourceHash ||
    record.partExpectedSizeBytes !== photo.sizeBytes
  ) {
    return 0;
  }

  const temporaryPath = path.join(
    temporaryDirectory,
    `${activityNo}-${photo.albumId}-${photo.id}.part`,
  );

  try {
    const handle = await openExistingRegularFile(temporaryPath);

    try {
      const size = (await handle.stat()).size;

      if (record.partComplete) {
        return size === photo.sizeBytes ? size : 0;
      }

      return size < photo.sizeBytes ? size : 0;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingFileError(error)) {
      return 0;
    }

    throw error;
  }
}

async function removeCompletedPartIfPresent(
  activityNo: number,
  photo: PhotoDescriptor,
  temporaryDirectory: string,
): Promise<void> {
  const temporaryPath = path.join(
    temporaryDirectory,
    `${activityNo}-${photo.albumId}-${photo.id}.part`,
  );

  try {
    const handle = await openExistingRegularFile(temporaryPath);
    const stats = await handle.stat();
    await handle.close();
    await removeOpenedRegularFile(temporaryPath, stats);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
}

async function openBoundPart(
  manifest: ManifestStore,
  activityNo: number,
  photo: PhotoDescriptor,
  temporaryPath: string,
): Promise<{ complete: boolean; handle: FileHandle; offset: number }> {
  const record = manifest.get(activityNo, photo.albumId, photo.id);
  const bindingMatches =
    record?.partSourceHash === photo.sourceHash &&
    record.partExpectedSizeBytes === photo.sizeBytes;
  let complete = false;
  let handle: FileHandle | undefined;

  try {
    handle = await openExistingRegularFile(temporaryPath);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  if (handle) {
    const stats = await handle.stat();
    const completionMatches = record?.partComplete
      ? stats.size === photo.sizeBytes
      : stats.size < photo.sizeBytes;

    if (!bindingMatches || !completionMatches) {
      await handle.close();
      await removeOpenedRegularFile(temporaryPath, stats);
      handle = undefined;
      manifest.clearPartBinding(activityNo, photo);
    } else {
      complete = record?.partComplete === true;
    }
  } else if (
    record?.partSourceHash ||
    record?.partExpectedSizeBytes ||
    record?.partComplete
  ) {
    manifest.clearPartBinding(activityNo, photo);
  }

  if (!handle) {
    manifest.bindPart(activityNo, photo);

    try {
      handle = await createExclusiveRegularFile(temporaryPath);
    } catch (error) {
      manifest.clearPartBinding(activityNo, photo);
      throw error;
    }
  } else if (!record?.partComplete) {
    manifest.bindPart(activityNo, photo);
  }

  return {
    complete,
    handle,
    offset: (await handle.stat()).size,
  };
}

export async function downloadActivity(
  options: DownloadActivityOptions,
  dependencies: DownloadActivityDependencies,
): Promise<DownloadActivityResult> {
  if (!options.acknowledgeRights) {
    throw new Error(
      "Bulk download requires explicit confirmation that you hold the necessary rights",
    );
  }

  if (
    !Number.isInteger(options.concurrency) ||
    options.concurrency < 1 ||
    options.concurrency > 3
  ) {
    throw new Error("Concurrency must be an integer between 1 and 3");
  }

  if (
    options.limit !== undefined &&
    (!Number.isSafeInteger(options.limit) ||
      options.limit <= 0 ||
      options.limit > MAX_PHOTOS_PER_RUN)
  ) {
    throw new Error(
      `Limit must be a positive integer no greater than ${MAX_PHOTOS_PER_RUN}`,
    );
  }

  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: options.eventTimeZone,
    }).format(0);
  } catch {
    throw new Error("Event timezone must be a valid IANA timezone");
  }

  const layout = await prepareSafeOutput(options.outputDirectory);
  const {
    managedDirectory,
    outputRoot,
    publicationDirectory,
    temporaryDirectory,
  } = layout;
  const outputLock = await acquireOutputLock(managedDirectory);
  let manifest: ManifestStore;

  try {
    manifest = await ManifestStore.open(managedDirectory);
  } catch (error) {
    await outputLock.release();
    throw error;
  }

  try {
    const retryCoordinator: RetryCoordinator = { notBefore: 0 };
    const discovery = await retrySourceOperation(
      () =>
        dependencies.source.discover(
          options.activityNo,
          options.signal,
          options.limit,
        ),
      retryCoordinator,
      options.signal,
    );
    const selectedPhotos =
      options.limit === undefined
        ? discovery.photos
        : discovery.photos.slice(0, options.limit);
    const result: DownloadActivityResult = {
      bytesDownloaded: 0,
      downloaded: 0,
      failed: 0,
      skipped: 0,
      total: selectedPhotos.length,
    };

    for (const photo of selectedPhotos) {
      manifest.upsertDiscovered(options.activityNo, photo);
    }

    const fileSystem = await statfs(outputRoot, { bigint: true });
    const availableBytes = fileSystem.bavail * fileSystem.bsize;
    let expectedBytes = 0n;
    const incompleteSizes: bigint[] = [];
    const verifiedCompleted = new Set<string>();

    for (const photo of selectedPhotos) {
      const existing = manifest.get(
        options.activityNo,
        photo.albumId,
        photo.id,
      );
      let alreadyMaterialized = false;

      if (existing?.status === "complete") {
        alreadyMaterialized = await completedFileExists(
          outputRoot,
          existing.finalPath,
          existing.sizeBytes,
          existing.sha256,
        );
      }

      if (alreadyMaterialized) {
        verifiedCompleted.add(photoKey(photo));
        await removeCompletedPartIfPresent(
          options.activityNo,
          photo,
          temporaryDirectory,
        );
      } else {
        const size = BigInt(photo.sizeBytes);
        const partialSize = BigInt(
          await resumablePartSize(
            manifest,
            options.activityNo,
            photo,
            temporaryDirectory,
          ),
        );
        expectedBytes += size - partialSize;
        incompleteSizes.push(size);
      }
    }
    const largestConcurrentCopies = incompleteSizes
      .sort((left, right) => (left > right ? -1 : left < right ? 1 : 0))
      .slice(0, options.concurrency)
      .reduce((sum, size) => sum + size, 0n);
    const requiredBytes = expectedBytes + largestConcurrentCopies;

    if (availableBytes < requiredBytes) {
      throw new Error(
        `Insufficient disk space: need at least ${requiredBytes} bytes including copy headroom`,
      );
    }

    const limitConcurrency = pLimit(options.concurrency);
    const circuitController = new AbortController();
    const operationSignal = options.signal
      ? AbortSignal.any([options.signal, circuitController.signal])
      : circuitController.signal;
    let sourceCircuit: PhotoSourceError | undefined;

    const outcomes = await Promise.allSettled(
      selectedPhotos.map((photo) =>
        limitConcurrency(async () => {
          if (options.signal?.aborted) {
            throw options.signal.reason;
          }

          try {
            const existing = manifest.get(
              options.activityNo,
              photo.albumId,
              photo.id,
            );

            if (
              existing?.status === "complete" &&
              verifiedCompleted.has(photoKey(photo))
            ) {
              result.skipped += 1;
              options.onProgress?.({
                completed: result.downloaded + result.failed + result.skipped,
                photoId: photo.id,
                status: "skipped",
                total: result.total,
              });
              return;
            }

            if (sourceCircuit) {
              throw sourceCircuit;
            }

            const temporaryPath = path.join(
              temporaryDirectory,
              `${options.activityNo}-${photo.albumId}-${photo.id}.part`,
            );
            const part = await openBoundPart(
              manifest,
              options.activityNo,
              photo,
              temporaryPath,
            );
            let partHandle: FileHandle | undefined = part.handle;
            const offset = part.offset;
            let bytesDownloaded = 0;
            try {
              if (!part.complete) {
                bytesDownloaded = await transferMissingBytes(
                  dependencies.source,
                  photo,
                  partHandle,
                  offset,
                  retryCoordinator,
                  operationSignal,
                );

                const transferred = await partHandle.stat();

                if (transferred.size !== photo.sizeBytes) {
                  throw new Error(
                    `Downloaded size mismatch for photo ${photo.id}`,
                  );
                }

                manifest.markPartComplete(options.activityNo, photo);
              }

              const downloaded = await partHandle.stat();

              if (downloaded.size !== photo.sizeBytes) {
                throw new Error(
                  `Downloaded size mismatch for photo ${photo.id}`,
                );
              }

              const mediaType = await fileTypeFromHandle(
                partHandle,
                downloaded.size,
              );

              if (!mediaType || !mediaType.mime.startsWith("image/")) {
                await partHandle.close();
                partHandle = undefined;
                await removeOpenedRegularFile(temporaryPath, downloaded);
                manifest.clearPartBinding(options.activityNo, photo);
                throw new Error(
                  `Downloaded content is not a supported image: ${photo.id}`,
                );
              }

              const embedded = await readEmbeddedExif(temporaryPath);
              await assertPathMatchesOpenedFile(temporaryPath, downloaded);
              const captureDate = chooseCaptureDate({
                albumDate: photo.albumDate,
                apiExifTimestampSeconds: photo.apiExifTimestampSeconds,
                createDate:
                  typeof embedded.CreateDate === "string"
                    ? embedded.CreateDate
                    : undefined,
                dateTimeOriginal:
                  typeof embedded.DateTimeOriginal === "string"
                    ? embedded.DateTimeOriginal
                    : undefined,
                eventTimeZone: options.eventTimeZone,
              }) ?? { date: "unknown-date", source: "unknown" as const };

              const relativePath = buildRelativeOutputPath({
                albumId: photo.albumId,
                albumName: photo.albumName,
                captureDate: captureDate.date,
                extension: mediaType.ext,
                photoId: photo.id,
                photoName: photo.name,
                rank: photo.rank,
              });
              const relativeDirectory = path.dirname(relativePath);
              const finalParent = await ensureDirectoryChain(
                outputRoot,
                relativeDirectory.split(path.sep),
              );
              const finalPath = path.join(
                finalParent,
                path.basename(relativePath),
              );
              const stagingPath = path.join(
                publicationDirectory,
                `${options.activityNo}-${photo.albumId}-${photo.id}.stage`,
              );
              const sha256 = await sha256Handle(partHandle, downloaded.size);
              await materializePart(
                partHandle,
                finalPath,
                stagingPath,
                downloaded.size,
                sha256,
              );
              await partHandle.close();
              partHandle = undefined;
              manifest.markComplete(options.activityNo, photo, {
                captureDate: captureDate.date,
                captureSource: captureDate.source,
                createDate:
                  typeof embedded.CreateDate === "string"
                    ? embedded.CreateDate
                    : undefined,
                dateTimeOriginal:
                  typeof embedded.DateTimeOriginal === "string"
                    ? embedded.DateTimeOriginal
                    : undefined,
                finalPath: relativePath,
                sha256,
                sizeBytes: downloaded.size,
              });
              await removeOpenedRegularFile(temporaryPath, downloaded).catch(
                () => undefined,
              );
            } finally {
              await partHandle?.close().catch(() => undefined);
            }

            result.bytesDownloaded += bytesDownloaded;
            result.downloaded += 1;
            options.onProgress?.({
              completed: result.downloaded + result.failed + result.skipped,
              photoId: photo.id,
              status: "downloaded",
              total: result.total,
            });
          } catch (error) {
            if (
              error instanceof PhotoSourceError &&
              (error.code === "access-denied" ||
                error.code === "invalid-response" ||
                error.code === "rate-limited")
            ) {
              sourceCircuit ??= error;
              circuitController.abort(sourceCircuit);
            }

            throw error;
          }
        }),
      ),
    );

    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === "fulfilled") {
        continue;
      }

      const photo = selectedPhotos[index];

      if (!photo) {
        continue;
      }

      if (options.signal?.aborted) {
        continue;
      }

      manifest.markFailed(
        options.activityNo,
        photo,
        safeErrorMessage(outcome.reason),
      );
      result.failed += 1;
      options.onProgress?.({
        completed: result.downloaded + result.failed + result.skipped,
        photoId: photo.id,
        status: "failed",
        total: result.total,
      });
    }

    if (options.signal?.aborted) {
      throw options.signal.reason;
    }

    return result;
  } finally {
    try {
      manifest.close();
    } finally {
      await outputLock.release();
    }
  }
}
