import { describe, expect, it } from "vitest";

import { buildRelativeOutputPath } from "../src/domain/output-path.js";

describe("buildRelativeOutputPath", () => {
  it("contains traversal characters inside a stable date and album directory", () => {
    expect(
      buildRelativeOutputPath({
        albumId: 4242,
        albumName: "../8.4",
        captureDate: "2026-08-04",
        extension: "jpg",
        photoId: 7001,
        photoName: "../../family/CON.jpg",
        rank: 1,
      }),
    ).toBe("2026-08-04/_8.4__album-4242/0001__pic-7001__CON_.jpg");
  });

  it("supports an explicit unknown-date quarantine directory", () => {
    expect(
      buildRelativeOutputPath({
        albumId: 42,
        albumName: "Unsorted",
        captureDate: "unknown-date",
        extension: "jpg",
        photoId: 7,
        photoName: "photo.jpg",
        rank: 1,
      }),
    ).toBe("unknown-date/Unsorted__album-42/0001__pic-7__photo.jpg");
  });
});
