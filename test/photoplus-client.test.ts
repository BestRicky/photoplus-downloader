import { describe, expect, it } from "vitest";

import { PhotoPlusClient } from "../src/sources/photoplus-client.js";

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
                item_num: 3,
                name: "Day 1",
                password: "must-not-leak",
                pic_num: 3,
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

    await expect(client.listAlbums(123_456)).resolves.toEqual([
      {
        albumId: 42,
        itemCount: 3,
        name: "Day 1",
        photoCount: 3,
        photoSort: 0,
        watermark: false,
      },
    ]);
    expect(requestedUrl?.pathname).toBe("/album/albums");
    expect(requestedUrl?.searchParams.get("_t")).toBe("1700000000000");
    expect(requestedUrl?.searchParams.get("_s")).toBe(
      "953c5233dd7f640ada478c1fb370f4e6",
    );
  });

  it("requests a static album page and resolves only the approved CDN host", async () => {
    let requestedUrl: URL | undefined;
    const client = new PhotoPlusClient({
      fetch: async (input) => {
        requestedUrl = new URL(String(input));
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

    const page = await client.listAlbumPage(42, 1, 2);

    expect(page.totalPages).toBe(1);
    expect(page.totalPhotos).toBe(1);
    expect(page.photos[0]).toMatchObject({
      albumPictureId: 9001,
      id: 7001,
      name: "IMG_0001.JPG",
      sizeBytes: 1234,
    });
    expect(page.photos[0]?.originUrl.hostname).toBe("pb.plusx.cn");
    expect(requestedUrl?.searchParams.get("count")).toBe("2");
    expect(requestedUrl?.searchParams.get("size")).toBe("2");
    expect(requestedUrl?.searchParams.get("page")).toBe("1");
    expect(requestedUrl?.searchParams.get("ppSign")).toBe("");
    expect(requestedUrl?.searchParams.get("picUpIndex")).toBe("");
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
          hash: "synthetic-hash",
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
