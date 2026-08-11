import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  stat,
  statfs,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import exifr from "exifr";
import { fileTypeFromFile } from "file-type";
import pLimit from "p-limit";

import { chooseCaptureDate } from "../domain/capture-date.js";
import { buildRelativeOutputPath } from "../domain/output-path.js";
import {
  PhotoSourceError,
  type OpenedPhoto,
  type PhotoDescriptor,
  type PhotoSource,
} from "../sources/photo-source.js";
import { ManifestStore } from "./manifest.js";
import { acquireOutputLock } from "./output-lock.js";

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

async function readEmbeddedExif(filePath: string): Promise<EmbeddedExif> {
  try {
    const embedded = (await exifr.parse(filePath, {
      pick: ["DateTimeOriginal", "CreateDate"],
      reviveValues: false,
      translateValues: false,
    })) as EmbeddedExif | undefined;

    return embedded ?? {};
  } catch {
    return {};
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");

  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }

  return hash.digest("hex");
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/https?:\/\/\S+/giu, "[redacted-url]").slice(0, 500);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function openWithRetry(
  source: PhotoSource,
  photo: PhotoDescriptor,
  offset: number,
  signal?: AbortSignal,
): Promise<OpenedPhoto> {
  const maximumAttempts = 3;

  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    try {
      return await source.open(photo, offset, signal);
    } catch (error) {
      if (
        !(error instanceof PhotoSourceError) ||
        !error.retryable ||
        attempt === maximumAttempts
      ) {
        throw error;
      }

      const waitMilliseconds =
        error.retryAfterMs ?? 500 * Math.pow(2, attempt - 1);
      await delay(waitMilliseconds, undefined, signal ? { signal } : undefined);
    }
  }

  throw new Error("Unreachable retry state");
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
    (!Number.isSafeInteger(options.limit) || options.limit <= 0)
  ) {
    throw new Error("Limit must be a positive integer");
  }

  const outputRoot = path.resolve(options.outputDirectory);
  const temporaryDirectory = path.join(outputRoot, ".photoplus", "tmp");
  await mkdir(temporaryDirectory, { mode: 0o700, recursive: true });
  await chmod(path.join(outputRoot, ".photoplus"), 0o700);
  const outputRootReal = await realpath(outputRoot);

  const outputLock = await acquireOutputLock(outputRoot);
  let manifest: ManifestStore;

  try {
    manifest = await ManifestStore.open(outputRoot);
  } catch (error) {
    await outputLock.release();
    throw error;
  }

  try {
    const discovery = await dependencies.source.discover(
      options.activityNo,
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

    for (const photo of selectedPhotos) {
      const existing = manifest.get(
        options.activityNo,
        photo.albumId,
        photo.id,
      );
      let alreadyMaterialized = false;

      if (existing?.status === "complete" && existing.finalPath) {
        const candidate = path.resolve(outputRoot, existing.finalPath);
        const relative = path.relative(outputRoot, candidate);

        if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
          try {
            const materialized = await stat(candidate);
            alreadyMaterialized =
              materialized.isFile() && materialized.size === existing.sizeBytes;
          } catch {
            alreadyMaterialized = false;
          }
        }
      }

      if (!alreadyMaterialized) {
        expectedBytes += BigInt(photo.sizeBytes);
      }
    }
    const minimumReserve = 512n * 1_024n * 1_024n;
    const proportionalReserve = expectedBytes / 20n;
    const reserveBytes =
      proportionalReserve > minimumReserve
        ? proportionalReserve
        : minimumReserve;

    if (availableBytes < expectedBytes + reserveBytes) {
      throw new Error(
        `Insufficient disk space: need at least ${expectedBytes + reserveBytes} bytes including reserve`,
      );
    }

    const limitConcurrency = pLimit(options.concurrency);
    let accessDenied: PhotoSourceError | undefined;

    const outcomes = await Promise.allSettled(
      selectedPhotos.map((photo) =>
        limitConcurrency(async () => {
          if (options.signal?.aborted) {
            throw options.signal.reason;
          }

          if (accessDenied) {
            throw accessDenied;
          }

          try {
            const existing = manifest.get(
              options.activityNo,
              photo.albumId,
              photo.id,
            );

            if (existing?.status === "complete" && existing.finalPath) {
              const finalPath = path.join(outputRoot, existing.finalPath);

              try {
                const completed = await stat(finalPath);

                if (
                  completed.isFile() &&
                  completed.size === existing.sizeBytes
                ) {
                  result.skipped += 1;
                  options.onProgress?.({
                    completed:
                      result.downloaded + result.failed + result.skipped,
                    photoId: photo.id,
                    status: "skipped",
                    total: result.total,
                  });
                  return;
                }
              } catch {
                // A missing or changed final file is downloaded again below.
              }
            }
            const temporaryPath = path.join(
              temporaryDirectory,
              `${options.activityNo}-${photo.albumId}-${photo.id}.part`,
            );
            manifest.markDownloading(options.activityNo, photo);
            let offset = 0;

            try {
              const partial = await stat(temporaryPath);

              if (!partial.isFile() || partial.size > photo.sizeBytes) {
                await unlink(temporaryPath);
              } else {
                offset = partial.size;
              }
            } catch {
              // No resumable file exists yet.
            }

            let bytesDownloaded = 0;
            let expectedTotalBytes = photo.sizeBytes;

            if (offset < photo.sizeBytes) {
              const opened = await openWithRetry(
                dependencies.source,
                photo,
                offset,
                options.signal,
              );
              let writeFlags: "a" | "w";

              if (
                offset > 0 &&
                opened.mode === "partial" &&
                opened.startByte === offset
              ) {
                writeFlags = "a";
                bytesDownloaded = opened.totalBytes - offset;
              } else if (opened.mode === "full" && opened.startByte === 0) {
                writeFlags = "w";
                bytesDownloaded = opened.totalBytes;
              } else {
                throw new Error(
                  `Invalid resume response for photo ${photo.id}`,
                );
              }

              expectedTotalBytes = opened.totalBytes;
              await pipeline(
                opened.body,
                createWriteStream(temporaryPath, {
                  flags: writeFlags,
                  mode: 0o600,
                }),
              );
            }

            const downloaded = await stat(temporaryPath);

            if (
              downloaded.size !== photo.sizeBytes ||
              downloaded.size !== expectedTotalBytes
            ) {
              throw new Error(`Downloaded size mismatch for photo ${photo.id}`);
            }

            const mediaType = await fileTypeFromFile(temporaryPath);

            if (!mediaType || !mediaType.mime.startsWith("image/")) {
              throw new Error(
                `Downloaded content is not a supported image: ${photo.id}`,
              );
            }

            const embedded = await readEmbeddedExif(temporaryPath);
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
            const finalPath = path.join(outputRoot, relativePath);
            const relativeCheck = path.relative(outputRoot, finalPath);

            if (
              relativeCheck.startsWith("..") ||
              path.isAbsolute(relativeCheck)
            ) {
              throw new Error("Refusing to write outside the output directory");
            }

            await mkdir(path.dirname(finalPath), {
              mode: 0o700,
              recursive: true,
            });
            const finalParentReal = await realpath(path.dirname(finalPath));
            const parentRelative = path.relative(
              outputRootReal,
              finalParentReal,
            );

            if (
              parentRelative.startsWith("..") ||
              path.isAbsolute(parentRelative)
            ) {
              throw new Error(
                "Refusing to write through a symlinked directory",
              );
            }

            const handle = await open(temporaryPath, "r");
            await handle.sync();
            await handle.close();
            const sha256 = await sha256File(temporaryPath);
            try {
              await link(temporaryPath, finalPath);
            } catch (error) {
              if (!hasErrorCode(error, "EEXIST")) {
                throw error;
              }

              const existingFinal = await lstat(finalPath);

              if (
                !existingFinal.isFile() ||
                existingFinal.isSymbolicLink() ||
                existingFinal.size !== downloaded.size ||
                (await sha256File(finalPath)) !== sha256
              ) {
                throw new Error(
                  `Refusing to overwrite a different existing file for photo ${photo.id}`,
                );
              }
            }
            await chmod(finalPath, 0o600);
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
            await unlink(temporaryPath);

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
              error.code === "access-denied"
            ) {
              accessDenied = error;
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
    manifest.close();
    await outputLock.release();
  }
}
