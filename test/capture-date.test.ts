import { describe, expect, it } from "vitest";

import { chooseCaptureDate } from "../src/domain/capture-date.js";

describe("chooseCaptureDate", () => {
  it("uses the embedded DateTimeOriginal calendar date before API and album fallbacks", () => {
    expect(
      chooseCaptureDate({
        dateTimeOriginal: "2026:08:05 23:59:59",
        createDate: "2026:08:06 00:00:01",
        apiExifTimestampSeconds: 1_785_843_743,
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-05", source: "DateTimeOriginal" });
  });

  it("falls back to CreateDate when DateTimeOriginal is unavailable", () => {
    expect(
      chooseCaptureDate({
        createDate: "2026:08:06 00:00:01",
        apiExifTimestampSeconds: 1_785_861_000,
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-06", source: "CreateDate" });
  });

  it("interprets the API EXIF timestamp in Asia/Shanghai", () => {
    expect(
      chooseCaptureDate({
        apiExifTimestampSeconds: 1_785_861_000,
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-05", source: "api_exif_timestamp" });
  });

  it("rejects impossible embedded dates and falls back to the album date", () => {
    expect(
      chooseCaptureDate({
        dateTimeOriginal: "2026:13:40 12:00:00",
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-04", source: "album_date" });
  });

  it("rejects impossible embedded clock values", () => {
    expect(
      chooseCaptureDate({
        dateTimeOriginal: "2026:08:05 25:00:00",
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-04", source: "album_date" });
  });

  it("falls back when an API timestamp is outside the JavaScript date range", () => {
    expect(
      chooseCaptureDate({
        apiExifTimestampSeconds: Number.MAX_SAFE_INTEGER,
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-04", source: "album_date" });
  });

  it("falls back when an API timestamp formats outside four-digit years", () => {
    expect(
      chooseCaptureDate({
        apiExifTimestampSeconds: 253_402_300_800,
        albumDate: "2026-08-04",
      }),
    ).toEqual({ date: "2026-08-04", source: "album_date" });
  });
});
