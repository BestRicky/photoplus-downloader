import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { downloadActivity } from "../src/downloader/index.js";
import { readDownloadStatus } from "../src/downloader/status.js";
import {
  PhotoSourceError,
  type PhotoSource,
} from "../src/sources/photo-source.js";
import { useTemporaryDirectory } from "./support/temporary-directory.js";

describe("downloadActivity", () => {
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
              hash: "synthetic-hash",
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
              hash: "synthetic-hash",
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
    const resumed = await downloadActivity(options, { source });

    expect(resumed).toEqual({
      bytesDownloaded: 0,
      downloaded: 0,
      failed: 0,
      skipped: 1,
      total: 1,
    });
    expect(openCalls).toBe(1);
  });

  it("resumes a partial photo only when the source confirms the byte offset", async () => {
    const outputDirectory = await useTemporaryDirectory();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const temporaryDirectory = `${outputDirectory}/.photoplus/tmp`;
    await mkdir(temporaryDirectory, { recursive: true });
    await writeFile(
      `${temporaryDirectory}/123456-42-7001.part`,
      jpeg.subarray(0, 2),
    );
    const observedOffsets: number[] = [];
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
              hash: "synthetic-hash",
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
    const temporaryDirectory = `${outputDirectory}/.photoplus/tmp`;
    await mkdir(temporaryDirectory, { recursive: true });
    await writeFile(`${temporaryDirectory}/123456-42-7001.part`, jpeg);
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
              hash: "synthetic-hash",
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
            hash: `synthetic-hash-${rank}`,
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
              hash: "synthetic-hash",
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
              hash: "synthetic-hash",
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
            hash: `synthetic-hash-${rank}`,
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
});
