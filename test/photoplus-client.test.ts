import { describe, expect, it } from "vitest";

import { PhotoPlusClient } from "../src/sources/photoplus-client.js";
import type { PhotoDescriptor } from "../src/sources/photo-source.js";

const DOCUMENTED_MAX_METADATA_RESPONSE_BYTES = 8 * 1024 * 1024;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function syntheticAlbum(albumId: number, photoCount: number) {
  return {
    album_id: albumId,
    item_num: photoCount,
    name: `Album ${albumId}`,
    pic_num: photoCount,
    pic_sort: 0,
    watermarkFlag: false,
  };
}

function syntheticPicture(id: number, overrides: Record<string, unknown> = {}) {
  return {
    album_pic_id: 9_000 + id,
    exif_timestamp: 1_700_000_000,
    height: 1,
    id,
    origin_img: `//pb.plusx.cn/photo-${id}.jpg?sign=opaque`,
    pic_hash: `hash-${id}`,
    pic_name: `IMG_${id}.JPG`,
    pic_size: 4,
    pic_up_index: 0,
    width: 1,
    ...overrides,
  };
}

function albumPageResponse(
  pictures: ReturnType<typeof syntheticPicture>[],
  totalPages: number,
  totalPhotos: number,
): Response {
  return jsonResponse({
    result: {
      album: {},
      pageTotal: totalPages,
      pic_total: totalPhotos,
      pics: pictures,
    },
    success: true,
  });
}

function photoDescriptor(
  overrides: Partial<PhotoDescriptor> = {},
): PhotoDescriptor {
  return {
    albumId: 42,
    albumName: "Day 1",
    albumPictureId: 9_001,
    apiExifTimestampSeconds: 1_700_000_000,
    sourceHash: "synthetic-hash",
    height: 1,
    id: 7_001,
    name: "IMG_0001.JPG",
    page: 1,
    rank: 1,
    sizeBytes: 4,
    width: 1,
    ...overrides,
  };
}

describe("PhotoPlusClient", () => {
  it("signs and schema-picks a synthetic album-list response", async () => {
    let requestedUrl: URL | undefined;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        requestedUrl = new URL(String(input));
        return new Response(
          JSON.stringify({
            result: [
              {
                album_id: 42,
                item_num: 0,
                name: "Day 1",
                password: "must-not-leak",
                pic_num: 0,
                pic_sort: 0,
                watermarkFlag: false,
              },
            ],
            success: true,
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      },
      now: () => 1_700_000_000_000,
    });

    await expect(client.discover(123_456)).resolves.toEqual({
      albums: [{ id: 42, name: "Day 1", photoCount: 0 }],
      photos: [],
    });
    expect(requestedUrl?.pathname).toBe("/album/albums");
    expect(requestedUrl?.searchParams.get("_t")).toBe("1700000000000");
    expect(requestedUrl?.searchParams.get("_s")).toBe(
      "953c5233dd7f640ada478c1fb370f4e6",
    );
  });

  it("rejects metadata whose declared Content-Length exceeds the byte limit", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        new Response("{}", {
          headers: {
            "content-length": String(
              DOCUMENTED_MAX_METADATA_RESPONSE_BYTES + 1,
            ),
          },
        }),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("metadata response exceeds"),
    });
  });

  it("rejects an oversized metadata body without Content-Length", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        new Response(
          new Uint8Array(DOCUMENTED_MAX_METADATA_RESPONSE_BYTES + 1),
        ),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("metadata response exceeds"),
    });
  });

  it("does not follow metadata redirects and classifies them as invalid", async () => {
    let cancelled = false;
    let redirectMode: string | undefined;
    const client = new PhotoPlusClient({
      fetch: async (_input, init) => {
        redirectMode = init?.redirect;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          headers: { location: "https://example.invalid/metadata" },
          status: 302,
        });
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("redirect"),
      retryable: false,
    });
    expect(redirectMode).toBe("manual");
    expect(cancelled).toBe(true);
  });

  it("rejects remote strings beyond their schema limits", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        jsonResponse({
          result: [
            {
              ...syntheticAlbum(42, 0),
              name: "A".repeat(1_025),
            },
          ],
          success: true,
        }),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("album-list schema"),
    });
  });

  it("rejects album and picture arrays beyond their schema limits", async () => {
    const oversizedAlbums = new PhotoPlusClient({
      fetch: async () =>
        jsonResponse({
          result: Array.from({ length: 1_001 }, (_, index) =>
            syntheticAlbum(index + 1, 0),
          ),
          success: true,
        }),
    });

    await expect(oversizedAlbums.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("album-list schema"),
    });

    const oversizedPage = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 201)],
            success: true,
          });
        }

        return albumPageResponse(
          Array.from({ length: 201 }, (_, index) =>
            syntheticPicture(index + 1),
          ),
          2,
          201,
        );
      },
    });

    await expect(oversizedPage.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("album-page schema"),
    });
  });

  it("rejects unsafe integers in public metadata", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            result: [
              {
                album_id: Number.MAX_SAFE_INTEGER + 1,
                item_num: 0,
                name: "Unsafe album",
                pic_num: 0,
                pic_sort: 0,
                watermarkFlag: false,
              },
            ],
            success: true,
          }),
          { status: 200 },
        ),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("rejects an unsafe integer encoded as an API timestamp string", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return new Response(
            JSON.stringify({
              result: [
                {
                  album_id: 42,
                  item_num: 1,
                  name: "Day 1",
                  pic_num: 1,
                  pic_sort: 0,
                  watermarkFlag: false,
                },
              ],
              success: true,
            }),
            { status: 200 },
          );
        }

        return new Response(
          JSON.stringify({
            result: {
              album: {},
              pageTotal: 1,
              pic_total: 1,
              pics: [
                {
                  album_pic_id: 9001,
                  exif_timestamp: "9007199254740992",
                  height: 1,
                  id: 7001,
                  origin_img: "//pb.plusx.cn/photo.jpg?sign=opaque",
                  pic_hash: "synthetic-hash",
                  pic_name: "IMG_0001.JPG",
                  pic_size: 4,
                  pic_up_index: 0,
                  width: 1,
                },
              ],
            },
            success: true,
          }),
          { status: 200 },
        );
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("preserves the complete Retry-After delay", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        new Response(null, {
          headers: { "retry-after": "120" },
          status: 429,
        }),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "rate-limited",
      retryAfterMs: 120_000,
    });
  });

  it("fails closed on an unreasonably long Retry-After delay", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        new Response(null, {
          headers: { "retry-after": "86401" },
          status: 429,
        }),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "rate-limited",
      retryable: false,
    });
  });

  it("fails closed when the album list reaches the public client limit", async () => {
    const client = new PhotoPlusClient({
      fetch: async () =>
        new Response(
          JSON.stringify({
            result: Array.from({ length: 1_000 }, (_, index) => ({
              album_id: index + 1,
              item_num: 0,
              name: `Album ${index + 1}`,
              pic_num: 0,
              pic_sort: 0,
              watermarkFlag: false,
            })),
            success: true,
          }),
          { status: 200 },
        ),
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("album list may be truncated"),
    });
  });

  it("fails closed before pagination when declared photo counts exceed local limits", async () => {
    let pageCalls = 0;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 50_001)],
            success: true,
          });
        }

        pageCalls += 1;
        return albumPageResponse([], 0, 0);
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("safe local photo limit"),
    });
    expect(pageCalls).toBe(0);
  });

  it("stops limited discovery after enough pages without applying full-run photo caps", async () => {
    let pageCalls = 0;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 50_001)],
            success: true,
          });
        }

        pageCalls += 1;
        const page = Number(url.searchParams.get("page"));
        const firstId = (page - 1) * 200 + 1;
        return albumPageResponse(
          Array.from({ length: 200 }, (_, index) =>
            syntheticPicture(firstId + index),
          ),
          251,
          50_001,
        );
      },
    });

    const discovery = await client.discover(123_456, undefined, 201);

    expect(discovery.photos).toHaveLength(201);
    expect(discovery.photos.at(-1)).toMatchObject({ id: 201, page: 2 });
    expect(pageCalls).toBe(2);
  });

  it("rejects a limited discovery that exceeds the per-run request bound", async () => {
    let fetchCalls = 0;
    const client = new PhotoPlusClient({
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("must reject before metadata access");
      },
    });

    await expect(client.discover(123_456, undefined, 100_001)).rejects.toThrow(
      /between 1 and 100000/iu,
    );
    expect(fetchCalls).toBe(0);
  });

  it("stops duplicate limited pages at the local page-request budget", async () => {
    let pageCalls = 0;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 200_001)],
            success: true,
          });
        }

        pageCalls += 1;
        return albumPageResponse([syntheticPicture(7_001)], 1_001, 200_001);
      },
    });

    await expect(client.discover(123_456, undefined, 2)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("page-request limit"),
    });
    expect(pageCalls).toBe(1_000);
  });

  it("rejects a first-page count that does not match the declared total", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 1)],
            success: true,
          });
        }

        return albumPageResponse([syntheticPicture(7_001)], 0, 1);
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("rejects a first-page total that differs from the album count", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 2)],
            success: true,
          });
        }

        return albumPageResponse([syntheticPicture(7_001)], 1, 1);
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it.each([
    { label: "page total", pageTotal: 3, photoTotal: 201 },
    { label: "photo total", pageTotal: 2, photoTotal: 202 },
  ])("rejects a changing $label on a later album page", async (testCase) => {
    const firstPage = Array.from({ length: 200 }, (_, index) =>
      syntheticPicture(index + 1),
    );
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 201)],
            success: true,
          });
        }

        return url.searchParams.get("page") === "1"
          ? albumPageResponse(firstPage, 2, 201)
          : albumPageResponse(
              [syntheticPicture(201)],
              testCase.pageTotal,
              testCase.photoTotal,
            );
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("rejects an oversized first album page", async () => {
    const oversizedPage = Array.from({ length: 201 }, (_, index) =>
      syntheticPicture(index + 1),
    );
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 201)],
            success: true,
          });
        }

        return albumPageResponse(oversizedPage, 2, 201);
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("rejects an album page larger than the requested page size", async () => {
    const firstPage = Array.from({ length: 200 }, (_, index) =>
      syntheticPicture(index + 1),
    );
    const oversizedPage = Array.from({ length: 201 }, (_, index) =>
      syntheticPicture(index + 201),
    );
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 401)],
            success: true,
          });
        }

        const page = url.searchParams.get("page");
        if (page === "1") return albumPageResponse(firstPage, 3, 401);
        if (page === "2") return albumPageResponse(oversizedPage, 3, 401);
        return albumPageResponse([syntheticPicture(1)], 3, 401);
      },
    });

    await expect(client.discover(123_456)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("deduplicates photos by album and photo identifier", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 1), syntheticAlbum(43, 1)],
            success: true,
          });
        }

        const albumId = Number(url.searchParams.get("albumId"));
        return albumPageResponse(
          [
            syntheticPicture(7_001, {
              album_pic_id: 9_000 + albumId,
              pic_hash: `hash-${albumId}`,
            }),
          ],
          1,
          1,
        );
      },
    });

    const discovery = await client.discover(123_456);

    expect(discovery.photos).toHaveLength(2);
    expect(discovery.photos.map((photo) => photo.albumId)).toEqual([42, 43]);
  });

  it("requests a static album page with the public client parameters", async () => {
    let requestedPageUrl: URL | undefined;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const requestedUrl = new URL(String(input));

        if (requestedUrl.pathname === "/album/albums") {
          return new Response(
            JSON.stringify({
              result: [
                {
                  album_id: 42,
                  item_num: 1,
                  name: "Day 1",
                  pic_num: 1,
                  pic_sort: 0,
                  watermarkFlag: false,
                },
              ],
              success: true,
            }),
            { status: 200 },
          );
        }

        requestedPageUrl = requestedUrl;
        return new Response(
          JSON.stringify({
            result: {
              album: {},
              pageTotal: 1,
              pic_total: 1,
              pics: [
                {
                  album_pic_id: 9001,
                  exif_timestamp: 1_700_000_000,
                  height: 3000,
                  id: 7001,
                  origin_img:
                    "//pb.plusx.cn/photos/original.jpg?sign=opaque-value",
                  pic_hash: "synthetic-hash",
                  pic_name: "IMG_0001.JPG",
                  pic_size: 1234,
                  pic_up_index: 0,
                  width: 4000,
                },
              ],
            },
            success: true,
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      },
      now: () => 1_700_000_000_000,
    });

    const discovery = await client.discover(123_456);

    expect(discovery.photos[0]).toMatchObject({
      albumPictureId: 9001,
      id: 7001,
      name: "IMG_0001.JPG",
      sizeBytes: 1234,
    });
    expect(JSON.stringify(discovery)).not.toContain("opaque-value");
    expect(requestedPageUrl?.searchParams.get("count")).toBe("200");
    expect(requestedPageUrl?.searchParams.get("size")).toBe("200");
    expect(requestedPageUrl?.searchParams.get("page")).toBe("1");
    expect(requestedPageUrl?.searchParams.get("ppSign")).toBe("");
    expect(requestedPageUrl?.searchParams.get("picUpIndex")).toBe("");
  });

  it("discovers synthetic photos without exposing signed URLs in the descriptor", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return new Response(
            JSON.stringify({
              result: [
                {
                  album_id: 42,
                  item_num: 1,
                  name: "Day 1",
                  pic_num: 1,
                  pic_sort: 0,
                  watermarkFlag: false,
                },
              ],
              success: true,
            }),
            { status: 200 },
          );
        }

        if (url.pathname === "/album/one") {
          return new Response(
            JSON.stringify({
              result: {
                album: {},
                pageTotal: 1,
                pic_total: 1,
                pics: [
                  {
                    album_pic_id: 9001,
                    exif_timestamp: 1_700_000_000,
                    height: 1,
                    id: 7001,
                    origin_img:
                      "//pb.plusx.cn/photos/original.jpg?sign=opaque-value",
                    pic_hash: "synthetic-hash",
                    pic_name: "IMG_0001.JPG",
                    pic_size: jpeg.byteLength,
                    pic_up_index: 0,
                    width: 1,
                  },
                ],
              },
              success: true,
            }),
            { status: 200 },
          );
        }

        if (url.hostname === "pb.plusx.cn") {
          return new Response(jpeg, {
            headers: {
              "content-length": String(jpeg.byteLength),
              "content-type": "image/jpeg",
            },
            status: 200,
          });
        }

        throw new Error("Unexpected synthetic request");
      },
      now: () => 1_700_000_000_000,
    });

    const discovery = await client.discover(123_456);

    expect(discovery.photos).toHaveLength(1);
    expect(discovery.photos[0]).toMatchObject({
      albumId: 42,
      id: 7001,
      page: 1,
      rank: 1,
    });
    expect(JSON.stringify(discovery)).not.toContain("opaque-value");

    const opened = await client.open(discovery.photos[0]!, 0);
    const chunks: Buffer[] = [];
    for await (const chunk of opened.body) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(jpeg);
  });

  it("discovers a photo without an API EXIF timestamp", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return new Response(
            JSON.stringify({
              result: [
                {
                  album_id: 42,
                  item_num: 1,
                  name: "Day 1",
                  pic_num: 1,
                  pic_sort: 0,
                  watermarkFlag: false,
                },
              ],
              success: true,
            }),
            { status: 200 },
          );
        }

        return new Response(
          JSON.stringify({
            result: {
              album: {},
              pageTotal: 1,
              pic_total: 1,
              pics: [
                {
                  album_pic_id: 9001,
                  height: 1,
                  id: 7001,
                  origin_img:
                    "//pb.plusx.cn/photos/original.jpg?sign=opaque-value",
                  pic_hash: "synthetic-hash",
                  pic_name: "IMG_0001.JPG",
                  pic_size: 4,
                  pic_up_index: 0,
                  width: 1,
                },
              ],
            },
            success: true,
          }),
          { status: 200 },
        );
      },
    });

    const discovery = await client.discover(123_456);

    expect(discovery.photos).toHaveLength(1);
    expect(discovery.photos[0]?.apiExifTimestampSeconds).toBeUndefined();
  });

  it.each([
    {
      contentLength: "2",
      contentRange: "bytes 1-2/4",
      label: "a mismatched start",
    },
    {
      contentLength: "3",
      contentRange: "bytes 2-4/4",
      label: "an end at the total length",
    },
    {
      contentLength: "1",
      contentRange: "bytes 2-2/4",
      label: "an incomplete end",
    },
    {
      contentLength: "0",
      contentRange: "bytes 2-1/4",
      label: "an end before the start",
    },
    {
      contentLength: "1",
      contentRange: "bytes 2-3/4",
      label: "a mismatched content length",
    },
    {
      contentLength: undefined,
      contentRange: "bytes 2-3/4",
      label: "a missing content length",
    },
    {
      contentLength: "2",
      contentRange: "bytes 2-3/5",
      label: "a total different from metadata",
    },
  ])("rejects a partial response with $label", async (testCase) => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                origin_img: "//pb.plusx.cn/photo.jpg?sign=opaque",
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        const headers = new Headers({
          "content-range": testCase.contentRange,
          "content-type": "image/jpeg",
        });
        if (testCase.contentLength !== undefined) {
          headers.set("content-length", testCase.contentLength);
        }

        return new Response(Buffer.from([0xff, 0xd9]), {
          headers,
          status: 206,
        });
      },
    });

    await expect(client.open(photoDescriptor(), 2)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("does not follow original redirects and classifies them as invalid", async () => {
    let cancelled = false;
    let originalRedirectMode: string | undefined;
    let originalRequests = 0;
    const client = new PhotoPlusClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        originalRequests += 1;
        originalRedirectMode = init?.redirect;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          headers: { location: "https://example.invalid/original" },
          status: 307,
        });
      },
    });

    await expect(client.open(photoDescriptor(), 0)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("redirect"),
      retryable: false,
    });
    expect(originalRedirectMode).toBe("manual");
    expect(originalRequests).toBe(1);
    expect(cancelled).toBe(true);
  });

  it("accepts a complete and consistent partial-response contract", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                origin_img: "//pb.plusx.cn/photo.jpg?sign=opaque",
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        return new Response(Buffer.from([0xff, 0xd9]), {
          headers: {
            "content-length": "2",
            "content-range": "bytes 2-3/4",
            "content-type": "image/jpeg",
          },
          status: 206,
        });
      },
    });

    await expect(client.open(photoDescriptor(), 2)).resolves.toMatchObject({
      mode: "partial",
      startByte: 2,
      totalBytes: 4,
    });
  });

  it("rejects a partial body that exceeds its declared Content-Range", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        return new Response(Buffer.from([0xff, 0xd9, 0x00]), {
          headers: {
            "content-length": "2",
            "content-range": "bytes 2-3/4",
            "content-type": "image/jpeg",
          },
          status: 206,
        });
      },
    });
    const opened = await client.open(photoDescriptor(), 2);

    await expect(
      (async () => {
        for await (const _chunk of opened.body) {
          // Consume the complete synthetic response.
        }
      })(),
    ).rejects.toMatchObject({ code: "invalid-response" });
  });

  it("maps an original response body transport error to a transient source error", async () => {
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Uint8Array.from([0xff]));
            controller.error(new Error("synthetic body interruption"));
          },
        });
        return new Response(body, {
          headers: {
            "content-length": "2",
            "content-range": "bytes 2-3/4",
            "content-type": "image/jpeg",
          },
          status: 206,
        });
      },
    });
    const opened = await client.open(photoDescriptor(), 2);

    await expect(
      (async () => {
        for await (const _chunk of opened.body) {
          // Consume until the synthetic transport error.
        }
      })(),
    ).rejects.toMatchObject({ code: "transient" });
  });

  it("cancels a full response whose Content-Length differs from discovery", async () => {
    let cancelled = false;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          headers: {
            "content-length": "5",
            "content-type": "image/jpeg",
          },
          status: 200,
        });
      },
    });

    await expect(client.open(photoDescriptor(), 0)).rejects.toMatchObject({
      code: "invalid-response",
    });
    expect(cancelled).toBe(true);
  });

  it("restarts from byte zero when a refreshed URL identifies a new resource", async () => {
    let albumPageCalls = 0;
    const originalRequests: Array<{ pathname: string; range: string | null }> =
      [];
    const client = new PhotoPlusClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          albumPageCalls += 1;
          const pathname = albumPageCalls === 1 ? "old.jpg" : "new.jpg";
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                origin_img: `//pb.plusx.cn/${pathname}?sign=${albumPageCalls}`,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        originalRequests.push({
          pathname: url.pathname,
          range: new Headers(init?.headers).get("range"),
        });
        if (url.pathname === "/old.jpg") {
          return new Response(null, { status: 403 });
        }

        return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
          headers: {
            "content-length": "4",
            "content-type": "image/jpeg",
          },
          status: 200,
        });
      },
    });

    await expect(client.open(photoDescriptor(), 2)).resolves.toMatchObject({
      mode: "full",
      startByte: 0,
      totalBytes: 4,
    });
    expect(originalRequests).toEqual([
      { pathname: "/old.jpg", range: "bytes=2-" },
      { pathname: "/new.jpg", range: null },
    ]);
  });

  it("keeps the resume offset when only the refreshed URL query changes", async () => {
    let albumPageCalls = 0;
    const ranges: Array<string | null> = [];
    const client = new PhotoPlusClient({
      fetch: async (input, init) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          albumPageCalls += 1;
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                origin_img: `//pb.plusx.cn/photo.jpg?sign=${albumPageCalls}`,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        ranges.push(new Headers(init?.headers).get("range"));
        if (ranges.length === 1) {
          return new Response(null, { status: 403 });
        }

        return new Response(Buffer.from([0xff, 0xd9]), {
          headers: {
            "content-length": "2",
            "content-range": "bytes 2-3/4",
            "content-type": "image/jpeg",
          },
          status: 206,
        });
      },
    });

    await expect(client.open(photoDescriptor(), 2)).resolves.toMatchObject({
      mode: "partial",
      startByte: 2,
      totalBytes: 4,
    });
    expect(ranges).toEqual(["bytes=2-", "bytes=2-"]);
  });

  it("fails closed when a refreshed URL belongs to changed source content", async () => {
    let albumPageCalls = 0;
    let originalCalls = 0;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          albumPageCalls += 1;
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                origin_img: `//pb.plusx.cn/photo.jpg?sign=${albumPageCalls}`,
                pic_hash:
                  albumPageCalls === 1
                    ? "synthetic-hash"
                    : "changed-source-hash",
              }),
            ],
            1,
            1,
          );
        }

        originalCalls += 1;
        return new Response(null, { status: 403 });
      },
    });

    await expect(client.open(photoDescriptor(), 2)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("changed identity"),
    });
    expect(albumPageCalls).toBe(2);
    expect(originalCalls).toBe(1);
  });

  it("does not let one photo refresh replace a changed neighbor cache entry", async () => {
    let albumPageCalls = 0;
    let changedNeighborRequests = 0;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/albums") {
          return jsonResponse({
            result: [syntheticAlbum(42, 2)],
            success: true,
          });
        }

        if (url.pathname === "/album/one") {
          albumPageCalls += 1;
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                origin_img: `//pb.plusx.cn/a.jpg?sign=${albumPageCalls}`,
              }),
              syntheticPicture(7_002, {
                origin_img:
                  albumPageCalls === 1
                    ? "//pb.plusx.cn/b-old.jpg?sign=1"
                    : `//pb.plusx.cn/b-new.jpg?sign=${albumPageCalls}`,
                pic_hash:
                  albumPageCalls === 1 ? "hash-7002" : "changed-neighbor",
              }),
            ],
            1,
            2,
          );
        }

        if (url.pathname === "/b-new.jpg") {
          changedNeighborRequests += 1;
          return new Response(Buffer.from([0xff, 0xd9]), {
            headers: {
              "content-length": "2",
              "content-range": "bytes 2-3/4",
              "content-type": "image/jpeg",
            },
            status: 206,
          });
        }

        return new Response(null, { status: 403 });
      },
    });
    const discovery = await client.discover(123_456);

    await expect(client.open(discovery.photos[0]!, 0)).rejects.toMatchObject({
      code: "access-denied",
    });
    await expect(client.open(discovery.photos[1]!, 2)).rejects.toMatchObject({
      code: "invalid-response",
      message: expect.stringContaining("changed identity"),
    });
    expect(changedNeighborRequests).toBe(0);
  });

  it("uses the discovered size when a full response omits Content-Length", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          return albumPageResponse(
            [
              syntheticPicture(7_001, {
                album_pic_id: 9_001,
                pic_hash: "synthetic-hash",
              }),
            ],
            1,
            1,
          );
        }

        return new Response(jpeg, {
          headers: { "content-type": "image/jpeg" },
          status: 200,
        });
      },
    });

    const opened = await client.open(photoDescriptor(), 0);

    expect(opened.mode).toBe("full");
    expect(opened.totalBytes).toBe(jpeg.byteLength);
  });

  it("refreshes a denied signed URL once and then fails closed", async () => {
    let albumPageCalls = 0;
    let originalCalls = 0;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        const url = new URL(String(input));

        if (url.pathname === "/album/one") {
          albumPageCalls += 1;
          return new Response(
            JSON.stringify({
              result: {
                album: {},
                pageTotal: 1,
                pic_total: 1,
                pics: [
                  {
                    album_pic_id: 9001,
                    exif_timestamp: 1_700_000_000,
                    height: 1,
                    id: 7001,
                    origin_img: `//pb.plusx.cn/photo.jpg?sign=opaque-${albumPageCalls}`,
                    pic_hash: "synthetic-hash",
                    pic_name: "IMG_0001.JPG",
                    pic_size: 4,
                    pic_up_index: 0,
                    width: 1,
                  },
                ],
              },
              success: true,
            }),
            { status: 200 },
          );
        }

        originalCalls += 1;
        return new Response(null, { status: 403 });
      },
    });

    await expect(
      client.open(
        {
          albumId: 42,
          albumName: "Day 1",
          albumPictureId: 9001,
          apiExifTimestampSeconds: 1_700_000_000,
          sourceHash: "synthetic-hash",
          height: 1,
          id: 7001,
          name: "IMG_0001.JPG",
          page: 1,
          rank: 1,
          sizeBytes: 4,
          width: 1,
        },
        0,
      ),
    ).rejects.toMatchObject({ code: "access-denied" });
    expect(albumPageCalls).toBe(2);
    expect(originalCalls).toBe(2);
  });
});
