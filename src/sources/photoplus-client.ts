import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

import { z } from "zod";

import {
  PhotoSourceError,
  type DiscoveredActivity,
  type OpenedPhoto,
  type PhotoDescriptor,
  type PhotoSource,
} from "./photo-source.js";

export interface PhotoPlusAlbum {
  albumId: number;
  itemCount: number;
  name: string;
  photoCount: number;
  photoSort: number;
  watermark: boolean;
}

export interface PhotoPlusPicture {
  albumPictureId: number;
  exifTimestampSeconds: number;
  hash: string;
  height: number;
  id: number;
  name: string;
  originUrl: URL;
  pictureUploadIndex: number;
  sizeBytes: number;
  width: number;
}

export interface PhotoPlusAlbumPage {
  photos: PhotoPlusPicture[];
  totalPages: number;
  totalPhotos: number;
}

type PublicParameter = boolean | null | number | string;
type Fetch = typeof globalThis.fetch;

export interface PhotoPlusClientOptions {
  fetch?: Fetch;
  now?: () => number;
}

const API_ORIGIN = "https://live.photoplus.cn";

// This is public client material embedded in PhotoPlus's browser application.
// It is not a user credential and may change without notice.
const PUBLIC_CLIENT_SIGNING_SUFFIX = "laxiaoheiwu";

const albumSchema = z.object({
  album_id: z.number().int().positive(),
  item_num: z.number().int().nonnegative(),
  name: z.string(),
  pic_num: z.number().int().nonnegative(),
  pic_sort: z.number().int(),
  watermarkFlag: z.boolean(),
});

const albumListResponseSchema = z.object({
  result: z.array(albumSchema),
  success: z.literal(true),
});

const numericValueSchema = z
  .union([z.number(), z.string().regex(/^\d+$/u)])
  .transform(Number)
  .pipe(z.number().finite().nonnegative());

const pictureSchema = z.object({
  album_pic_id: z.number().int().positive(),
  exif_timestamp: numericValueSchema,
  height: z.number().int().positive(),
  id: z.number().int().positive(),
  origin_img: z.string().min(1),
  pic_hash: z.string().min(1),
  pic_name: z.string().min(1),
  pic_size: z.number().int().nonnegative(),
  pic_up_index: z.number().int(),
  width: z.number().int().positive(),
});

const albumPageResponseSchema = z.object({
  result: z.object({
    pageTotal: z.number().int().nonnegative(),
    pic_total: z.number().int().nonnegative(),
    pics: z.array(pictureSchema),
  }),
  success: z.literal(true),
});

function approvedOriginUrl(value: string): URL {
  const url = new URL(value, API_ORIGIN);

  if (
    url.protocol !== "https:" ||
    url.hostname !== "pb.plusx.cn" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new PhotoSourceError(
      "invalid-response",
      "PhotoPlus returned an unapproved original-photo host",
    );
  }

  return url;
}

function retryAfterMilliseconds(response: Response): number | undefined {
  const value = response.headers.get("retry-after");

  if (!value) {
    return undefined;
  }

  const seconds = Number(value);

  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, 60_000);
  }

  const date = Date.parse(value);
  return Number.isFinite(date)
    ? Math.min(Math.max(date - Date.now(), 0), 60_000)
    : undefined;
}

function responseError(response: Response, context: string): PhotoSourceError {
  if (response.status === 429) {
    return new PhotoSourceError(
      "rate-limited",
      `${context} was rate limited (HTTP 429)`,
      { retryAfterMs: retryAfterMilliseconds(response) },
    );
  }

  if (response.status === 408 || response.status >= 500) {
    return new PhotoSourceError(
      "transient",
      `${context} failed temporarily with HTTP ${response.status}`,
    );
  }

  if (response.status === 401 || response.status === 403) {
    return new PhotoSourceError(
      "access-denied",
      `${context} was denied with HTTP ${response.status}`,
    );
  }

  if (response.status === 404) {
    return new PhotoSourceError("not-found", `${context} was not found`);
  }

  return new PhotoSourceError(
    "invalid-response",
    `${context} failed with HTTP ${response.status}`,
  );
}

function requestSignal(
  signal: AbortSignal | undefined,
  timeoutMilliseconds: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMilliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function signParameters(
  businessParameters: Record<string, PublicParameter>,
  timestamp: number,
): Record<string, PublicParameter> {
  const material: Record<string, PublicParameter> = {
    ...businessParameters,
    _t: timestamp,
  };
  const canonical = Object.keys(material)
    .sort()
    .flatMap((key) => {
      const value = material[key];
      return value === null ? [] : [`${key}=${JSON.stringify(value)}`];
    })
    .join("&")
    .replaceAll('"', "");
  const signature = createHash("md5")
    .update(canonical + PUBLIC_CLIENT_SIGNING_SUFFIX, "utf8")
    .digest("hex");

  return { ...businessParameters, _s: signature, _t: timestamp };
}

export class PhotoPlusClient implements PhotoSource {
  readonly #fetch: Fetch;
  readonly #now: () => number;
  readonly #originUrls = new Map<string, URL>();

  constructor(options: PhotoPlusClientOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  async listAlbums(
    activityNo: number,
    signal?: AbortSignal,
  ): Promise<PhotoPlusAlbum[]> {
    const response = await this.#get(
      "/album/albums",
      { activityNo, count: 1_000 },
      signal,
    );
    const body = albumListResponseSchema.safeParse(await response.json());

    if (!body.success) {
      throw new PhotoSourceError(
        "invalid-response",
        "PhotoPlus returned an unexpected album-list schema",
        { cause: body.error },
      );
    }

    return body.data.result.map((album) => ({
      albumId: album.album_id,
      itemCount: album.item_num,
      name: album.name,
      photoCount: album.pic_num,
      photoSort: album.pic_sort,
      watermark: album.watermarkFlag,
    }));
  }

  async listAlbumPage(
    albumId: number,
    page: number,
    pageSize: number,
    signal?: AbortSignal,
  ): Promise<PhotoPlusAlbumPage> {
    const response = await this.#get(
      "/album/one",
      {
        albumId,
        count: pageSize,
        page,
        picUpIndex: "",
        ppSign: "",
        size: pageSize,
      },
      signal,
    );
    const body = albumPageResponseSchema.safeParse(await response.json());

    if (!body.success) {
      throw new PhotoSourceError(
        "invalid-response",
        "PhotoPlus returned an unexpected album-page schema",
        { cause: body.error },
      );
    }

    const photos = body.data.result.pics.map((picture) => ({
      albumPictureId: picture.album_pic_id,
      exifTimestampSeconds: picture.exif_timestamp,
      hash: picture.pic_hash,
      height: picture.height,
      id: picture.id,
      name: picture.pic_name,
      originUrl: approvedOriginUrl(picture.origin_img),
      pictureUploadIndex: picture.pic_up_index,
      sizeBytes: picture.pic_size,
      width: picture.width,
    }));

    for (const photo of photos) {
      this.#originUrls.set(`${albumId}:${photo.id}`, photo.originUrl);
    }

    return {
      photos,
      totalPages: body.data.result.pageTotal,
      totalPhotos: body.data.result.pic_total,
    };
  }

  async discover(
    activityNo: number,
    signal?: AbortSignal,
  ): Promise<DiscoveredActivity> {
    const albums = await this.listAlbums(activityNo, signal);
    const photos: PhotoDescriptor[] = [];
    const seen = new Set<number>();
    const pageSize = 200;

    for (const album of albums) {
      if (album.photoCount === 0) {
        continue;
      }

      const firstPage = await this.listAlbumPage(
        album.albumId,
        1,
        pageSize,
        signal,
      );
      const pages = [firstPage];

      for (let page = 2; page <= firstPage.totalPages; page += 1) {
        pages.push(
          await this.listAlbumPage(album.albumId, page, pageSize, signal),
        );
      }

      let rank = 0;

      for (const [pageIndex, page] of pages.entries()) {
        for (const picture of page.photos) {
          if (seen.has(picture.id)) {
            continue;
          }

          seen.add(picture.id);
          rank += 1;
          photos.push({
            albumId: album.albumId,
            albumName: album.name,
            albumPictureId: picture.albumPictureId,
            apiExifTimestampSeconds: picture.exifTimestampSeconds,
            hash: picture.hash,
            height: picture.height,
            id: picture.id,
            name: picture.name,
            page: pageIndex + 1,
            rank,
            sizeBytes: picture.sizeBytes,
            width: picture.width,
          });
        }
      }

      if (rank !== firstPage.totalPhotos || rank !== album.photoCount) {
        throw new PhotoSourceError(
          "invalid-response",
          `PhotoPlus album ${album.albumId} changed while it was being discovered`,
        );
      }
    }

    return {
      albums: albums.map((album) => ({
        id: album.albumId,
        name: album.name,
        photoCount: album.photoCount,
      })),
      photos,
    };
  }

  async open(
    photo: PhotoDescriptor,
    offset: number,
    signal?: AbortSignal,
  ): Promise<OpenedPhoto> {
    let originUrl = this.#originUrls.get(`${photo.albumId}:${photo.id}`);

    if (!originUrl) {
      originUrl = await this.#refreshOriginUrl(photo, signal);
    }

    let response = await this.#openOrigin(originUrl, offset, signal);

    if (response.status === 401 || response.status === 403) {
      originUrl = await this.#refreshOriginUrl(photo, signal);
      response = await this.#openOrigin(originUrl, offset, signal);
    }

    if (response.status !== 200 && response.status !== 206) {
      throw responseError(response, `Original photo ${photo.id}`);
    }

    if (!response.body) {
      throw new PhotoSourceError(
        "invalid-response",
        `PhotoPlus returned an empty body for photo ${photo.id}`,
      );
    }

    const contentLength = Number(response.headers.get("content-length"));
    const contentType = response.headers.get("content-type") ?? undefined;

    if (response.status === 206) {
      const contentRange = response.headers.get("content-range");
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(contentRange ?? "");

      if (!match) {
        throw new PhotoSourceError(
          "invalid-response",
          `Invalid partial response for photo ${photo.id}`,
        );
      }

      const startByte = Number(match[1]);
      const totalBytes = Number(match[3]);

      if (startByte !== offset || !Number.isSafeInteger(totalBytes)) {
        throw new PhotoSourceError(
          "invalid-response",
          `Mismatched partial response for photo ${photo.id}`,
        );
      }

      return {
        body: Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
        contentType,
        mode: "partial",
        startByte,
        totalBytes,
      };
    }

    return {
      body: Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      contentType,
      mode: "full",
      startByte: 0,
      totalBytes:
        Number.isSafeInteger(contentLength) && contentLength >= 0
          ? contentLength
          : photo.sizeBytes,
    };
  }

  async #refreshOriginUrl(
    photo: PhotoDescriptor,
    signal?: AbortSignal,
  ): Promise<URL> {
    const page = await this.listAlbumPage(
      photo.albumId,
      photo.page,
      200,
      signal,
    );
    const refreshed = page.photos.find(
      (candidate) => candidate.id === photo.id,
    );

    if (!refreshed) {
      throw new PhotoSourceError(
        "not-found",
        `Photo ${photo.id} disappeared while refreshing its URL`,
      );
    }

    return refreshed.originUrl;
  }

  async #openOrigin(
    originUrl: URL,
    offset: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.#fetch(originUrl, {
        headers: {
          accept: "image/*",
          ...(offset > 0 ? { range: `bytes=${offset}-` } : {}),
        },
        redirect: "error",
        signal: requestSignal(signal, 120_000),
      });
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason;
      }

      throw new PhotoSourceError(
        "transient",
        "PhotoPlus original request failed before receiving a response",
        { cause: error },
      );
    }
  }

  async #get(
    pathname: string,
    parameters: Record<string, PublicParameter>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const url = new URL(pathname, API_ORIGIN);
    const signed = signParameters(parameters, this.#now());

    for (const [key, value] of Object.entries(signed)) {
      if (value !== null) {
        url.searchParams.set(key, String(value));
      }
    }

    let response: Response;

    try {
      response = await this.#fetch(url, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: requestSignal(signal, 15_000),
      });
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason;
      }

      throw new PhotoSourceError(
        "transient",
        "PhotoPlus metadata request failed before receiving a response",
        { cause: error },
      );
    }

    if (!response.ok) {
      throw responseError(response, "PhotoPlus metadata request");
    }

    return response;
  }
}
