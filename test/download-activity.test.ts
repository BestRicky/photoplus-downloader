import {
  access,
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import {
  downloadActivity,
  withoutExifrPhotoUploadPrompt,
} from "../src/downloader/index.js";
import {
  readDownloadStatus,
  verifyDownload,
} from "../src/downloader/status.js";
import {
  PhotoSourceError,
  type PhotoDescriptor,
  type PhotoSource,
} from "../src/sources/photo-source.js";
import { useTemporaryDirectory } from "./support/temporary-directory.js";

async function leaveCompleteBoundPart(
  outputDirectory: string,
  descriptor: PhotoDescriptor,
  bytes: Buffer,
): Promise<void> {
  const outsideDirectory = await useTemporaryDirectory();
  const blockedDatePath = path.join(outputDirectory, "2026-08-05");
  await symlink(outsideDirectory, blockedDatePath);
  const source: PhotoSource = {
    async discover() {
      return {
        albums: [
          {
            id: descriptor.albumId,
            name: descriptor.albumName,
            photoCount: 1,
          },
        ],
        photos: [descriptor],
      };
    },
    async open() {
      return {
        body: Readable.from(bytes),
        contentType: "image/jpeg",
        mode: "full",
        startByte: 0,
        totalBytes: bytes.byteLength,
      };
    },
  };

  await expect(
    downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    ),
  ).resolves.toMatchObject({ downloaded: 0, failed: 1 });
  await rename(blockedDatePath, `${blockedDatePath}.blocked`);
}

describe("downloadActivity", () => {
  it("suppresses an EXIF dependency prompt to upload the photo", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await withoutExifrPhotoUploadPrompt(async () => {
        console.warn(
          "ILOC box has more than one extent but we're only processing one\n" +
            "Please create an issue at https://github.com/MikeKovarik/exifr with this file",
        );
      });

      expect(warning).not.toHaveBeenCalled();

      console.warn("A different EXIF warning that must remain visible");
      expect(warning).toHaveBeenCalledWith(
        "A different EXIF warning that must remain visible",
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("downloads one synthetic original and files it by the API EXIF date", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [
            {
              id: 42,
              name: "Day 1",
              photoCount: 1,
            },
          ],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: jpeg.byteLength,
              width: 1,
            },
          ],
        };
      },
      async open() {
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result).toEqual({
      bytesDownloaded: jpeg.byteLength,
      downloaded: 1,
      failed: 0,
      skipped: 0,
      total: 1,
    });
    await expect(
      readFile(
        `${outputDirectory}/2026-08-05/Day 1__album-42/0001__pic-7001__IMG_0001.jpg`,
      ),
    ).resolves.toEqual(jpeg);
    await expect(readDownloadStatus(outputDirectory)).resolves.toMatchObject({
      complete: 1,
      failed: 0,
      total: 1,
    });
  });

  it("skips a verified completed photo when the same activity is resumed", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: jpeg.byteLength,
              width: 1,
            },
          ],
        };
      },
      async open() {
        openCalls += 1;
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    const options = {
      acknowledgeRights: true,
      activityNo: 123_456,
      concurrency: 1,
      eventTimeZone: "Asia/Shanghai",
      outputDirectory,
    };

    await downloadActivity(options, { source });
    const orphanPart = path.join(
      outputDirectory,
      ".photoplus/tmp/123456-42-7001.part",
    );
    await writeFile(orphanPart, jpeg);
    const resumed = await downloadActivity(options, { source });

    expect(resumed).toEqual({
      bytesDownloaded: 0,
      downloaded: 0,
      failed: 0,
      skipped: 1,
      total: 1,
    });
    expect(openCalls).toBe(1);
    await expect(access(orphanPart)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not skip a completed file whose same-size contents changed", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let openCalls = 0;
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        openCalls += 1;
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    const options = {
      acknowledgeRights: true,
      activityNo: 123_456,
      concurrency: 1,
      eventTimeZone: "Asia/Shanghai",
      outputDirectory,
    };
    const finalPath = path.join(
      outputDirectory,
      "2026-08-05/Day 1__album-42/0001__pic-7001__IMG_0001.jpg",
    );
    await downloadActivity(options, { source });
    const changed = Buffer.from([0xff, 0xd8, 0x00, 0xd9]);
    await writeFile(finalPath, changed);

    const resumed = await downloadActivity(options, { source });

    expect(resumed).toMatchObject({ downloaded: 0, failed: 1, skipped: 0 });
    expect(openCalls).toBe(2);
    await expect(readFile(finalPath)).resolves.toEqual(changed);
  });

  it("refuses a symlink in the parent chain of a completed file", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const outsideDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let openCalls = 0;
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        openCalls += 1;
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    const options = {
      acknowledgeRights: true,
      activityNo: 123_456,
      concurrency: 1,
      eventTimeZone: "Asia/Shanghai",
      outputDirectory,
    };
    await downloadActivity(options, { source });
    const dateDirectory = path.join(outputDirectory, "2026-08-05");
    await rename(dateDirectory, path.join(outputDirectory, "date-backup"));
    await symlink(outsideDirectory, dateDirectory);

    await expect(verifyDownload(outputDirectory)).resolves.toMatchObject({
      issues: [
        {
          reason: expect.stringMatching(/symbolic-link output parent/iu),
        },
      ],
      verified: 0,
    });

    await expect(downloadActivity(options, { source })).rejects.toThrow(
      /symbolic-link output parent/iu,
    );
    expect(openCalls).toBe(1);
    await expect(readdir(outsideDirectory)).resolves.toEqual([]);
  });

  it("resumes a partial photo only when the source confirms the byte offset", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const descriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const interrupted: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        return {
          body: Readable.from(
            (async function* () {
              yield jpeg.subarray(0, 2);
              await new Promise<void>((resolve) => setImmediate(resolve));
              throw new Error("synthetic interruption");
            })(),
          ),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source: interrupted },
    );
    await expect(
      stat(`${outputDirectory}/.photoplus/tmp/123456-42-7001.part`),
    ).resolves.toMatchObject({ size: 2 });
    const observedOffsets: number[] = [];
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open(_photo, offset) {
        observedOffsets.push(offset);
        return {
          body: Readable.from(jpeg.subarray(offset)),
          contentType: "image/jpeg",
          mode: "partial",
          startByte: offset,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(observedOffsets).toEqual([2]);
    await expect(
      readFile(
        `${outputDirectory}/2026-08-05/Day 1__album-42/0001__pic-7001__IMG_0001.jpg`,
      ),
    ).resolves.toEqual(jpeg);
  });

  it("verifies a complete part file without requesting the original again", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const descriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    await leaveCompleteBoundPart(outputDirectory, descriptor, jpeg);
    await expect(
      stat(`${outputDirectory}/.photoplus/tmp/123456-42-7001.part`),
    ).resolves.toMatchObject({ size: jpeg.byteLength });
    const stagingPath = path.join(
      outputDirectory,
      ".photoplus/publish/123456-42-7001.stage",
    );
    await writeFile(stagingPath, jpeg.subarray(0, 2));
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        openCalls += 1;
        throw new Error("should not open a complete part");
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.downloaded).toBe(1);
    expect(result.bytesDownloaded).toBe(0);
    expect(openCalls).toBe(0);
    await expect(access(stagingPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recovers a crash after an output hard link was published", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    await leaveCompleteBoundPart(outputDirectory, descriptor, jpeg);
    const stagingPath = path.join(
      outputDirectory,
      ".photoplus/publish/123456-42-7001.stage",
    );
    const finalDirectory = path.join(
      outputDirectory,
      "2026-08-05/Day 1__album-42",
    );
    const finalPath = path.join(finalDirectory, "0001__pic-7001__IMG_0001.jpg");
    await mkdir(finalDirectory, { recursive: true });
    await writeFile(stagingPath, jpeg);
    await link(stagingPath, finalPath);
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        openCalls += 1;
        throw new Error("should recover without opening the source");
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result).toMatchObject({ downloaded: 1, failed: 0 });
    expect(openCalls).toBe(0);
    await expect(readFile(finalPath)).resolves.toEqual(jpeg);
    await expect(access(stagingPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(finalPath)).resolves.toMatchObject({ nlink: 1 });
  });

  it("honors the bounded download concurrency", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let inFlight = 0;
    let maximumInFlight = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 2 }],
          photos: [1, 2].map((rank) => ({
            albumId: 42,
            albumName: "Day 1",
            albumPictureId: 9000 + rank,
            apiExifTimestampSeconds: 1_785_861_000,
            sourceHash: `synthetic-hash-${rank}`,
            height: 1,
            id: 7000 + rank,
            name: `IMG_000${rank}.JPG`,
            page: 1,
            rank,
            sizeBytes: jpeg.byteLength,
            width: 1,
          })),
        };
      },
      async open() {
        inFlight += 1;
        maximumInFlight = Math.max(maximumInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 2,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(maximumInFlight).toBe(2);
  });

  it("records an individual photo failure and returns a partial result", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: 4,
              width: 1,
            },
          ],
        };
      },
      async open() {
        throw new Error("synthetic network failure");
      },
    };

    await expect(
      downloadActivity(
        {
          acknowledgeRights: true,
          activityNo: 123_456,
          concurrency: 1,
          eventTimeZone: "Asia/Shanghai",
          outputDirectory,
        },
        { source },
      ),
    ).resolves.toMatchObject({ downloaded: 0, failed: 1, total: 1 });
    await expect(readDownloadStatus(outputDirectory)).resolves.toMatchObject({
      complete: 0,
      failed: 1,
      total: 1,
    });
  });

  it("retries a transient source failure with a finite budget", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: jpeg.byteLength,
              width: 1,
            },
          ],
        };
      },
      async open() {
        openCalls += 1;

        if (openCalls === 1) {
          throw new PhotoSourceError("transient", "synthetic timeout", {
            retryAfterMs: 1,
          });
        }

        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.downloaded).toBe(1);
    expect(openCalls).toBe(2);
  });

  it("resumes from bytes retained after a transient response-body failure", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const observedOffsets: number[] = [];
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open(_photo, offset) {
        observedOffsets.push(offset);

        if (offset === 0) {
          return {
            body: Readable.from(
              (async function* () {
                yield jpeg.subarray(0, 2);
                throw new PhotoSourceError(
                  "transient",
                  "synthetic body interruption",
                  { retryAfterMs: 1 },
                );
              })(),
            ),
            contentType: "image/jpeg",
            mode: "full",
            startByte: 0,
            totalBytes: jpeg.byteLength,
          };
        }

        return {
          body: Readable.from(jpeg.subarray(offset)),
          contentType: "image/jpeg",
          mode: "partial",
          startByte: offset,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result).toMatchObject({ downloaded: 1, failed: 0 });
    expect(observedOffsets).toEqual([0, 2]);
  });

  it("does not accept full-length bytes when the response stream then fails", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const observedOffsets: number[] = [];
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open(_photo, offset) {
        observedOffsets.push(offset);

        if (observedOffsets.length === 1) {
          return {
            body: Readable.from(
              (async function* () {
                yield jpeg;
                await new Promise<void>((resolve) => setImmediate(resolve));
                throw new PhotoSourceError(
                  "transient",
                  "synthetic failure after the last byte",
                  { retryAfterMs: 1 },
                );
              })(),
            ),
            contentType: "image/jpeg",
            mode: "full",
            startByte: 0,
            totalBytes: jpeg.byteLength,
          };
        }

        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    await expect(
      downloadActivity(
        {
          acknowledgeRights: true,
          activityNo: 123_456,
          concurrency: 1,
          eventTimeZone: "Asia/Shanghai",
          outputDirectory,
        },
        { source },
      ),
    ).resolves.toMatchObject({ downloaded: 1, failed: 0 });
    expect(observedOffsets).toEqual([0, 0]);
  });

  it("discards a full-size part that was not durably confirmed", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const interrupted: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        return {
          body: Readable.from(
            (async function* () {
              yield jpeg.subarray(0, 2);
              throw new Error("synthetic process interruption");
            })(),
          ),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    const options = {
      acknowledgeRights: true,
      activityNo: 123_456,
      concurrency: 1,
      eventTimeZone: "Asia/Shanghai",
      outputDirectory,
    };

    await expect(
      downloadActivity(options, { source: interrupted }),
    ).resolves.toMatchObject({ downloaded: 0, failed: 1 });
    const partPath = path.join(
      outputDirectory,
      ".photoplus/tmp/123456-42-7001.part",
    );
    await writeFile(partPath, jpeg);

    const observedOffsets: number[] = [];
    const valid: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open(_photo, offset) {
        observedOffsets.push(offset);
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    await expect(
      downloadActivity(options, { source: valid }),
    ).resolves.toMatchObject({ downloaded: 1, failed: 0 });
    expect(observedOffsets).toEqual([0]);
  });

  it("retries transient metadata discovery with the same finite budget", async () => {
    const outputDirectory = await useTemporaryDirectory();
    let discoveryCalls = 0;
    const source: PhotoSource = {
      async discover() {
        discoveryCalls += 1;

        if (discoveryCalls === 1) {
          throw new PhotoSourceError("transient", "synthetic metadata 503", {
            retryAfterMs: 1,
          });
        }

        return { albums: [], photos: [] };
      },
      async open() {
        throw new Error("not reached");
      },
    };

    await expect(
      downloadActivity(
        {
          acknowledgeRights: true,
          activityNo: 123_456,
          concurrency: 1,
          eventTimeZone: "Asia/Shanghai",
          outputDirectory,
        },
        { source },
      ),
    ).resolves.toMatchObject({ total: 0 });
    expect(discoveryCalls).toBe(2);
  });

  it("opens the access-denied circuit after the first blocked original", async () => {
    const outputDirectory = await useTemporaryDirectory();
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 3 }],
          photos: [1, 2, 3].map((rank) => ({
            albumId: 42,
            albumName: "Day 1",
            albumPictureId: 9000 + rank,
            apiExifTimestampSeconds: 1_785_861_000,
            sourceHash: `synthetic-hash-${rank}`,
            height: 1,
            id: 7000 + rank,
            name: `IMG_000${rank}.JPG`,
            page: 1,
            rank,
            sizeBytes: 4,
            width: 1,
          })),
        };
      },
      async open() {
        openCalls += 1;
        throw new PhotoSourceError("access-denied", "synthetic HTTP 403");
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(3);
    expect(openCalls).toBe(1);
  });

  it("opens a circuit after the first original-response contract mismatch", async () => {
    const outputDirectory = await useTemporaryDirectory();
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 3 }],
          photos: [1, 2, 3].map((rank) => ({
            albumId: 42,
            albumName: "Day 1",
            albumPictureId: 9000 + rank,
            apiExifTimestampSeconds: 1_785_861_000,
            sourceHash: `synthetic-hash-${rank}`,
            height: 1,
            id: 7000 + rank,
            name: `IMG_000${rank}.JPG`,
            page: 1,
            rank,
            sizeBytes: 4,
            width: 1,
          })),
        };
      },
      async open() {
        openCalls += 1;
        throw new PhotoSourceError(
          "invalid-response",
          "synthetic CDN contract drift",
        );
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(3);
    expect(openCalls).toBe(1);
  });

  it("preserves a queued completed photo after a source circuit opens", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const completed: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9002,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "complete-hash",
      height: 1,
      id: 7002,
      name: "IMG_0002.JPG",
      page: 1,
      rank: 2,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const blocked: PhotoDescriptor = {
      ...completed,
      albumPictureId: 9001,
      sourceHash: "blocked-hash",
      id: 7001,
      name: "IMG_0001.JPG",
      rank: 1,
    };
    let openCalls = 0;
    const firstSource: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [completed],
        };
      },
      async open() {
        openCalls += 1;
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    const options = {
      acknowledgeRights: true,
      activityNo: 123_456,
      concurrency: 1,
      eventTimeZone: "Asia/Shanghai",
      outputDirectory,
    };
    await downloadActivity(options, { source: firstSource });
    const secondSource: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 2 }],
          photos: [blocked, completed],
        };
      },
      async open(photo) {
        openCalls += 1;

        if (photo.id === blocked.id) {
          throw new PhotoSourceError("access-denied", "synthetic HTTP 403");
        }

        throw new Error("completed photo must be skipped");
      },
    };

    const resumed = await downloadActivity(options, { source: secondSource });

    expect(resumed).toMatchObject({ failed: 1, skipped: 1, total: 2 });
    expect(openCalls).toBe(2);
    await expect(readDownloadStatus(outputDirectory)).resolves.toMatchObject({
      complete: 1,
      failed: 1,
    });
  });

  it("opens a global circuit after the first photo exhausts rate limits", async () => {
    const outputDirectory = await useTemporaryDirectory();
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 3 }],
          photos: [1, 2, 3].map((rank) => ({
            albumId: 42,
            albumName: "Day 1",
            albumPictureId: 9000 + rank,
            apiExifTimestampSeconds: 1_785_861_000,
            sourceHash: `synthetic-hash-${rank}`,
            height: 1,
            id: 7000 + rank,
            name: `IMG_000${rank}.JPG`,
            page: 1,
            rank,
            sizeBytes: 4,
            width: 1,
          })),
        };
      },
      async open() {
        openCalls += 1;
        throw new PhotoSourceError("rate-limited", "synthetic HTTP 429", {
          retryAfterMs: 1,
        });
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(3);
    expect(openCalls).toBe(3);
  });

  it("opens the rate-limit circuit immediately for an unsafe Retry-After", async () => {
    const outputDirectory = await useTemporaryDirectory();
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 3 }],
          photos: [1, 2, 3].map((rank) => ({
            albumId: 42,
            albumName: "Day 1",
            albumPictureId: 9000 + rank,
            apiExifTimestampSeconds: 1_785_861_000,
            sourceHash: `synthetic-hash-${rank}`,
            height: 1,
            id: 7000 + rank,
            name: `IMG_000${rank}.JPG`,
            page: 1,
            rank,
            sizeBytes: 4,
            width: 1,
          })),
        };
      },
      async open() {
        openCalls += 1;
        throw new PhotoSourceError("rate-limited", "synthetic long wait", {
          retryable: false,
        });
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(3);
    expect(openCalls).toBe(1);
  });

  it("never writes more bytes than the discovered photo size", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const expected = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const oversized = Buffer.concat([expected, Buffer.from([0x00])]);
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: expected.byteLength,
              width: 1,
            },
          ],
        };
      },
      async open() {
        return {
          body: Readable.from(oversized),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: expected.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(1);
    const part = await stat(
      path.join(outputDirectory, ".photoplus/tmp/123456-42-7001.part"),
    );
    expect(part.size).toBeLessThanOrEqual(expected.byteLength);
  });

  it("rolls back bytes from an invalid response before a later resume", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const descriptor: PhotoDescriptor = {
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash: "synthetic-hash",
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    };
    const invalid: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open() {
        return {
          body: Readable.from(
            (async function* () {
              yield jpeg.subarray(0, 2);
              throw new PhotoSourceError(
                "invalid-response",
                "synthetic short body contract",
              );
            })(),
          ),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };
    const options = {
      acknowledgeRights: true,
      activityNo: 123_456,
      concurrency: 1,
      eventTimeZone: "Asia/Shanghai",
      outputDirectory,
    };

    await expect(
      downloadActivity(options, { source: invalid }),
    ).resolves.toMatchObject({ failed: 1 });
    await expect(
      stat(path.join(outputDirectory, ".photoplus/tmp/123456-42-7001.part")),
    ).resolves.toMatchObject({ size: 0 });
    const observedOffsets: number[] = [];
    const valid: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor],
        };
      },
      async open(_photo, offset) {
        observedOffsets.push(offset);
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    await expect(
      downloadActivity(options, { source: valid }),
    ).resolves.toMatchObject({ downloaded: 1, failed: 0 });
    expect(observedOffsets).toEqual([0]);
  });

  it("does not resume a part when the source identity changed", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const descriptor = (sourceHash: string) => ({
      albumId: 42,
      albumName: "Day 1",
      albumPictureId: 9001,
      apiExifTimestampSeconds: 1_785_861_000,
      sourceHash,
      height: 1,
      id: 7001,
      name: "IMG_0001.JPG",
      page: 1,
      rank: 1,
      sizeBytes: jpeg.byteLength,
      width: 1,
    });
    const interrupted: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor("old-source-hash")],
        };
      },
      async open() {
        return {
          body: Readable.from(
            (async function* () {
              yield jpeg.subarray(0, 2);
              await new Promise<void>((resolve) => setImmediate(resolve));
              throw new Error("synthetic interruption");
            })(),
          ),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source: interrupted },
    );
    await expect(
      stat(`${outputDirectory}/.photoplus/tmp/123456-42-7001.part`),
    ).resolves.toMatchObject({ size: 2 });

    const observedOffsets: number[] = [];
    const changed: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [descriptor("new-source-hash")],
        };
      },
      async open(_photo, offset) {
        observedOffsets.push(offset);
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source: changed },
    );

    expect(result.downloaded).toBe(1);
    expect(observedOffsets).toEqual([0]);
  });

  it("refuses a symlinked managed directory before writing through it", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const outsideDirectory = await useTemporaryDirectory();
    await symlink(outsideDirectory, path.join(outputDirectory, ".photoplus"));
    let discoveryCalls = 0;
    const source: PhotoSource = {
      async discover() {
        discoveryCalls += 1;
        return { albums: [], photos: [] };
      },
      async open() {
        throw new Error("not reached");
      },
    };

    await expect(
      downloadActivity(
        {
          acknowledgeRights: true,
          activityNo: 123_456,
          concurrency: 1,
          eventTimeZone: "Asia/Shanghai",
          outputDirectory,
        },
        { source },
      ),
    ).rejects.toThrow(/symbolic link|symlink/iu);
    expect(discoveryCalls).toBe(0);
    await expect(readdir(outsideDirectory)).resolves.toEqual([]);
  });

  it("does not create directories through a symlinked date folder", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const outsideDirectory = await useTemporaryDirectory();
    await symlink(outsideDirectory, path.join(outputDirectory, "2026-08-05"));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: jpeg.byteLength,
              width: 1,
            },
          ],
        };
      },
      async open() {
        return {
          body: Readable.from(jpeg),
          contentType: "image/jpeg",
          mode: "full",
          startByte: 0,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(1);
    await expect(readdir(outsideDirectory)).resolves.toEqual([]);
  });

  it("never follows a pre-created symlink at a part path", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const temporaryDirectory = path.join(outputDirectory, ".photoplus", "tmp");
    await mkdir(temporaryDirectory, { recursive: true });
    const outsideDirectory = await useTemporaryDirectory();
    const outsideFile = path.join(outsideDirectory, "outside.jpg");
    const original = Buffer.from([0xff, 0xd8]);
    await writeFile(outsideFile, original);
    await symlink(
      outsideFile,
      path.join(temporaryDirectory, "123456-42-7001.part"),
    );
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: jpeg.byteLength,
              width: 1,
            },
          ],
        };
      },
      async open() {
        return {
          body: Readable.from(jpeg.subarray(2)),
          contentType: "image/jpeg",
          mode: "partial",
          startByte: 2,
          totalBytes: jpeg.byteLength,
        };
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(1);
    await expect(readFile(outsideFile)).resolves.toEqual(original);
  });

  it("never writes through a pre-created hard link at a part path", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const temporaryDirectory = path.join(outputDirectory, ".photoplus", "tmp");
    await mkdir(temporaryDirectory, { recursive: true });
    const outsideDirectory = await useTemporaryDirectory();
    const outsideFile = path.join(outsideDirectory, "outside.jpg");
    const original = Buffer.from([0xff, 0xd8]);
    await writeFile(outsideFile, original);
    await link(
      outsideFile,
      path.join(temporaryDirectory, "123456-42-7001.part"),
    );
    let openCalls = 0;
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: 4,
              width: 1,
            },
          ],
        };
      },
      async open() {
        openCalls += 1;
        throw new Error("must fail before opening the source");
      },
    };

    const result = await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    expect(result.failed).toBe(1);
    expect(openCalls).toBe(0);
    await expect(readFile(outsideFile)).resolves.toEqual(original);
  });

  it("redacts absolute, protocol-relative, and encoded URLs before persistence", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const sentinel = "never-persist-this-signature";
    const source: PhotoSource = {
      async discover() {
        return {
          albums: [{ id: 42, name: "Day 1", photoCount: 1 }],
          photos: [
            {
              albumId: 42,
              albumName: "Day 1",
              albumPictureId: 9001,
              apiExifTimestampSeconds: 1_785_861_000,
              sourceHash: "synthetic-hash",
              height: 1,
              id: 7001,
              name: "IMG_0001.JPG",
              page: 1,
              rank: 1,
              sizeBytes: 4,
              width: 1,
            },
          ],
        };
      },
      async open() {
        throw new Error(
          `https://pb.plusx.cn/a.jpg?sign=${sentinel} //pb.plusx.cn/b.jpg?sign=${sentinel} https%3A%2F%2Fpb.plusx.cn%2Fc.jpg%3Fsign%3D${sentinel}`,
        );
      },
    };

    await downloadActivity(
      {
        acknowledgeRights: true,
        activityNo: 123_456,
        concurrency: 1,
        eventTimeZone: "Asia/Shanghai",
        outputDirectory,
      },
      { source },
    );

    const database = new DatabaseSync(
      path.join(outputDirectory, ".photoplus", "manifest.sqlite"),
      { readOnly: true },
    );
    const row = database
      .prepare("SELECT error FROM photos WHERE photo_id = 7001")
      .get() as { error: string };
    database.close();
    expect(row.error).not.toContain(sentinel);
    expect(row.error).toContain("[redacted-url]");
  });
});
