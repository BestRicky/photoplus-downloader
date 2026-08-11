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

interface PhotoPlusAlbum {
  albumId: number;
  itemCount: number;
  name: string;
  photoCount: number;
  photoSort: number;
  watermark: boolean;
}

interface PhotoPlusPicture {
  albumPictureId: number;
  exifTimestampSeconds?: number | undefined;
  sourceHash: string;
  height: number;
  id: number;
  name: string;
  originUrl: URL;
  pictureUploadIndex: number;
  sizeBytes: number;
  width: number;
}

interface PhotoPlusAlbumPage {
  photos: PhotoPlusPicture[];
  totalPages: number;
  totalPhotos: number;
}

interface OriginCacheEntry {
  albumPictureId: number;
  height: number;
  sizeBytes: number;
  sourceHash: string;
  url: URL;
  width: number;
}

type PublicParameter = boolean | null | number | string;
type Fetch = typeof globalThis.fetch;

export interface PhotoPlusClientOptions {
  fetch?: Fetch;
  now?: () => number;
}

const API_ORIGIN = "https://live.photoplus.cn";
const ALBUM_LIST_LIMIT = 1_000;
const ALBUM_PAGE_SIZE = 200;
const MAX_ACTIVITY_ALBUMS = 500;
const MAX_ACTIVITY_PHOTOS = 100_000;
const MAX_ALBUM_PHOTOS = 50_000;
const MAX_DISCOVERY_PAGE_REQUESTS = 1_000;
const MAX_METADATA_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_NAME_CHARACTERS = 1_024;
const MAX_ORIGIN_URL_CHARACTERS = 8_192;
const MAX_SOURCE_HASH_CHARACTERS = 256;
const MAX_NUMERIC_STRING_CHARACTERS = 16;
const MAX_RETRY_AFTER_MILLISECONDS = 24 * 60 * 60 * 1_000;

// This is public client material embedded in PhotoPlus's browser application.
// It is not a user credential and may change without notice.
const PUBLIC_CLIENT_SIGNING_SUFFIX = "laxiaoheiwu";

const safeIntegerSchema = z.number().int().safe();
const nonnegativeSafeIntegerSchema = safeIntegerSchema.nonnegative();
const positiveSafeIntegerSchema = safeIntegerSchema.positive();

const albumSchema = z.object({
  album_id: positiveSafeIntegerSchema,
  item_num: nonnegativeSafeIntegerSchema,
  name: z.string().max(MAX_NAME_CHARACTERS),
  pic_num: nonnegativeSafeIntegerSchema,
  pic_sort: safeIntegerSchema,
  watermarkFlag: z.boolean(),
});

const albumListResponseSchema = z.object({
  result: z.array(albumSchema).max(ALBUM_LIST_LIMIT),
  success: z.literal(true),
});

const numericValueSchema = z
  .union([
    z.number(),
    z.string().max(MAX_NUMERIC_STRING_CHARACTERS).regex(/^\d+$/u),
  ])
  .transform(Number)
  .pipe(nonnegativeSafeIntegerSchema);

const pictureSchema = z.object({
  album_pic_id: positiveSafeIntegerSchema,
  exif_timestamp: numericValueSchema.optional(),
  height: positiveSafeIntegerSchema,
  id: positiveSafeIntegerSchema,
  origin_img: z.string().min(1).max(MAX_ORIGIN_URL_CHARACTERS),
  pic_hash: z.string().min(1).max(MAX_SOURCE_HASH_CHARACTERS),
  pic_name: z.string().min(1).max(MAX_NAME_CHARACTERS),
  pic_size: nonnegativeSafeIntegerSchema,
  pic_up_index: safeIntegerSchema,
  width: positiveSafeIntegerSchema,
});

const albumPageResponseSchema = z.object({
  result: z.object({
    pageTotal: nonnegativeSafeIntegerSchema,
    pic_total: nonnegativeSafeIntegerSchema,
    pics: z.array(pictureSchema).max(ALBUM_PAGE_SIZE),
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

function exactResponseBody(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number,
  photoId: number,
  signal?: AbortSignal,
): Readable {
  const source = Readable.fromWeb(body);

  return Readable.from(
    (async function* () {
      let receivedBytes = 0;

      try {
        for await (const value of source) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          receivedBytes += chunk.byteLength;

          if (receivedBytes > expectedBytes) {
            throw new PhotoSourceError(
              "invalid-response",
              `Photo ${photoId} response exceeded its declared byte range`,
            );
          }

          yield chunk;
        }
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason;
        }

        if (error instanceof PhotoSourceError) {
          throw error;
        }

        throw new PhotoSourceError(
          "transient",
          `Photo ${photoId} response body failed during transfer`,
          { cause: error },
        );
      } finally {
        source.destroy();
      }

      if (receivedBytes !== expectedBytes) {
        throw new PhotoSourceError(
          "invalid-response",
          `Photo ${photoId} response did not match its declared byte range`,
        );
      }
    })(),
  );
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readMetadataJson(
  response: Response,
  signal?: AbortSignal,
): Promise<unknown> {
  const contentLengthHeader = response.headers.get("content-length");

  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);

    if (
      !/^\d+$/u.test(contentLengthHeader) ||
      !Number.isSafeInteger(contentLength) ||
      contentLength > MAX_METADATA_RESPONSE_BYTES
    ) {
      await cancelResponseBody(response);
      throw new PhotoSourceError(
        "invalid-response",
        `PhotoPlus metadata response exceeds or has an invalid ${MAX_METADATA_RESPONSE_BYTES}-byte Content-Length`,
      );
    }
  }

  if (!response.body) {
    throw new PhotoSourceError(
      "invalid-response",
      "PhotoPlus metadata response had an empty body",
    );
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      if (value.byteLength > MAX_METADATA_RESPONSE_BYTES - receivedBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PhotoSourceError(
          "invalid-response",
          `PhotoPlus metadata response exceeds ${MAX_METADATA_RESPONSE_BYTES} bytes`,
        );
      }

      chunks.push(value);
      receivedBytes += value.byteLength;
    }
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }

    if (error instanceof PhotoSourceError) {
      throw error;
    }

    throw new PhotoSourceError(
      "transient",
      "PhotoPlus metadata response body failed during transfer",
      { cause: error },
    );
  } finally {
    reader.releaseLock();
  }

  try {
    const bytes = Buffer.concat(chunks, receivedBytes);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new PhotoSourceError(
      "invalid-response",
      "PhotoPlus metadata response was not valid UTF-8 JSON",
      { cause: error },
    );
  }
}

function retryAfterMilliseconds(response: Response): number | undefined {
  const value = response.headers.get("retry-after");

  if (!value) {
    return undefined;
  }

  const seconds = Number(value);
  let milliseconds: number;

  if (Number.isFinite(seconds) && seconds >= 0) {
    milliseconds = seconds * 1_000;
  } else {
    const date = Date.parse(value);

    if (!Number.isFinite(date)) {
      return undefined;
    }

    milliseconds = Math.max(date - Date.now(), 0);
  }

  if (
    !Number.isFinite(milliseconds) ||
    milliseconds > MAX_RETRY_AFTER_MILLISECONDS
  ) {
    throw new PhotoSourceError(
      "rate-limited",
      "PhotoPlus returned an unreasonably long Retry-After delay",
      { retryable: false },
    );
  }

  return milliseconds;
}

function responseError(response: Response, context: string): PhotoSourceError {
  if (response.status >= 300 && response.status < 400) {
    return new PhotoSourceError(
      "invalid-response",
      `${context} returned an unexpected redirect (HTTP ${response.status})`,
      { retryable: false },
    );
  }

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
  readonly #origins = new Map<string, OriginCacheEntry>();

  constructor(options: PhotoPlusClientOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
  }

  async #listAlbums(
    activityNo: number,
    signal?: AbortSignal,
  ): Promise<PhotoPlusAlbum[]> {
    const response = await this.#get(
      "/album/albums",
      { activityNo, count: ALBUM_LIST_LIMIT },
      signal,
    );
    const body = albumListResponseSchema.safeParse(
      await readMetadataJson(response, signal),
    );

    if (!body.success) {
      throw new PhotoSourceError(
        "invalid-response",
        "PhotoPlus returned an unexpected album-list schema",
        { cause: body.error },
      );
    }

    if (body.data.result.length >= ALBUM_LIST_LIMIT) {
      throw new PhotoSourceError(
        "invalid-response",
        "PhotoPlus album list may be truncated at the public client limit",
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

  async #listAlbumPage(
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
    const body = albumPageResponseSchema.safeParse(
      await readMetadataJson(response, signal),
    );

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
      sourceHash: picture.pic_hash,
      height: picture.height,
      id: picture.id,
      name: picture.pic_name,
      originUrl: approvedOriginUrl(picture.origin_img),
      pictureUploadIndex: picture.pic_up_index,
      sizeBytes: picture.pic_size,
      width: picture.width,
    }));

    return {
      photos,
      totalPages: body.data.result.pageTotal,
      totalPhotos: body.data.result.pic_total,
    };
  }

  async discover(
    activityNo: number,
    signal?: AbortSignal,
    maximumPhotos?: number,
  ): Promise<DiscoveredActivity> {
    if (
      maximumPhotos !== undefined &&
      (!Number.isSafeInteger(maximumPhotos) ||
        maximumPhotos <= 0 ||
        maximumPhotos > MAX_ACTIVITY_PHOTOS)
    ) {
      throw new RangeError(
        `Maximum photos must be between 1 and ${MAX_ACTIVITY_PHOTOS}`,
      );
    }

    const albums = await this.#listAlbums(activityNo, signal);
    const photos: PhotoDescriptor[] = [];
    const seen = new Set<string>();
    const pageSize = ALBUM_PAGE_SIZE;
    let declaredActivityPhotos = 0;
    let pageRequests = 0;
    const listPage = async (
      albumId: number,
      page: number,
    ): Promise<PhotoPlusAlbumPage> => {
      if (pageRequests >= MAX_DISCOVERY_PAGE_REQUESTS) {
        throw new PhotoSourceError(
          "invalid-response",
          "PhotoPlus discovery exceeded the safe local page-request limit",
        );
      }

      pageRequests += 1;
      return this.#listAlbumPage(albumId, page, pageSize, signal);
    };

    if (maximumPhotos === undefined && albums.length > MAX_ACTIVITY_ALBUMS) {
      throw new PhotoSourceError(
        "invalid-response",
        "PhotoPlus activity exceeds the safe local album limit",
      );
    }

    if (maximumPhotos === undefined) {
      for (const album of albums) {
        if (
          album.photoCount > MAX_ALBUM_PHOTOS ||
          declaredActivityPhotos > MAX_ACTIVITY_PHOTOS - album.photoCount
        ) {
          throw new PhotoSourceError(
            "invalid-response",
            "PhotoPlus activity exceeds the safe local photo limit",
          );
        }

        declaredActivityPhotos += album.photoCount;
      }
    }

    for (const album of albums) {
      if (
        album.photoCount === 0 ||
        (maximumPhotos !== undefined && photos.length >= maximumPhotos)
      ) {
        continue;
      }

      const firstPage = await listPage(album.albumId, 1);

      if (
        firstPage.totalPhotos !== album.photoCount ||
        firstPage.totalPages !== Math.ceil(firstPage.totalPhotos / pageSize) ||
        firstPage.photos.length > pageSize
      ) {
        throw new PhotoSourceError(
          "invalid-response",
          `PhotoPlus album ${album.albumId} returned inconsistent first-page totals`,
        );
      }

      let rank = 0;
      let visitedPages = 0;

      for (
        let pageNumber = 1;
        pageNumber <= firstPage.totalPages;
        pageNumber += 1
      ) {
        const page =
          pageNumber === 1
            ? firstPage
            : await listPage(album.albumId, pageNumber);

        if (
          page.totalPages !== firstPage.totalPages ||
          page.totalPhotos !== firstPage.totalPhotos ||
          page.photos.length > pageSize
        ) {
          throw new PhotoSourceError(
            "invalid-response",
            `PhotoPlus album ${album.albumId} returned inconsistent page ${pageNumber}`,
          );
        }

        visitedPages = pageNumber;

        for (const picture of page.photos) {
          const deduplicationKey = `${album.albumId}:${picture.id}`;

          if (seen.has(deduplicationKey)) {
            continue;
          }

          seen.add(deduplicationKey);
          rank += 1;
          const descriptor: PhotoDescriptor = {
            albumId: album.albumId,
            albumName: album.name,
            albumPictureId: picture.albumPictureId,
            apiExifTimestampSeconds: picture.exifTimestampSeconds,
            sourceHash: picture.sourceHash,
            height: picture.height,
            id: picture.id,
            name: picture.name,
            page: pageNumber,
            rank,
            sizeBytes: picture.sizeBytes,
            width: picture.width,
          };
          photos.push(descriptor);
          this.#origins.set(deduplicationKey, {
            albumPictureId: descriptor.albumPictureId,
            height: descriptor.height,
            sizeBytes: descriptor.sizeBytes,
            sourceHash: descriptor.sourceHash,
            url: picture.originUrl,
            width: descriptor.width,
          });

          if (maximumPhotos !== undefined && photos.length >= maximumPhotos) {
            break;
          }
        }

        if (maximumPhotos !== undefined && photos.length >= maximumPhotos) {
          break;
        }
      }

      const fetchedEveryPage = visitedPages === firstPage.totalPages;
      const reachedLimit =
        maximumPhotos !== undefined && photos.length >= maximumPhotos;

      if (
        fetchedEveryPage &&
        !reachedLimit &&
        (rank !== firstPage.totalPhotos || rank !== album.photoCount)
      ) {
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
    const cacheKey = `${photo.albumId}:${photo.id}`;
    const cached = this.#origins.get(cacheKey);
    let originUrl =
      cached &&
      cached.albumPictureId === photo.albumPictureId &&
      cached.sourceHash === photo.sourceHash &&
      cached.sizeBytes === photo.sizeBytes &&
      cached.width === photo.width &&
      cached.height === photo.height
        ? cached.url
        : undefined;

    if (!originUrl) {
      originUrl = await this.#refreshOriginUrl(photo, signal);
    }

    let response = await this.#openOrigin(originUrl, offset, signal);

    if (response.status === 401 || response.status === 403) {
      await cancelResponseBody(response);
      const refreshedOriginUrl = await this.#refreshOriginUrl(photo, signal);

      if (
        refreshedOriginUrl.origin !== originUrl.origin ||
        refreshedOriginUrl.pathname !== originUrl.pathname
      ) {
        offset = 0;
      }

      originUrl = refreshedOriginUrl;
      response = await this.#openOrigin(originUrl, offset, signal);
    }

    if (response.status !== 200 && response.status !== 206) {
      await cancelResponseBody(response);
      throw responseError(response, `Original photo ${photo.id}`);
    }

    if (!response.body) {
      throw new PhotoSourceError(
        "invalid-response",
        `PhotoPlus returned an empty body for photo ${photo.id}`,
      );
    }

    const contentLengthHeader = response.headers.get("content-length");
    const contentLength =
      contentLengthHeader === null ? undefined : Number(contentLengthHeader);
    const contentType = response.headers.get("content-type") ?? undefined;

    if (response.status === 206) {
      const contentRange = response.headers.get("content-range");
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(contentRange ?? "");

      if (!match) {
        await cancelResponseBody(response);
        throw new PhotoSourceError(
          "invalid-response",
          `Invalid partial response for photo ${photo.id}`,
        );
      }

      const startByte = Number(match[1]);
      const endByte = Number(match[2]);
      const totalBytes = Number(match[3]);
      const partialContentLength = Number(contentLengthHeader);

      if (
        startByte !== offset ||
        !Number.isSafeInteger(startByte) ||
        !Number.isSafeInteger(endByte) ||
        !Number.isSafeInteger(totalBytes) ||
        endByte < startByte ||
        endByte !== totalBytes - 1 ||
        totalBytes !== photo.sizeBytes ||
        contentLengthHeader === null ||
        !/^\d+$/u.test(contentLengthHeader) ||
        !Number.isSafeInteger(partialContentLength) ||
        partialContentLength !== endByte - startByte + 1
      ) {
        await cancelResponseBody(response);
        throw new PhotoSourceError(
          "invalid-response",
          `Mismatched partial response for photo ${photo.id}`,
        );
      }

      return {
        body: exactResponseBody(
          response.body as ReadableStream<Uint8Array>,
          partialContentLength,
          photo.id,
          signal,
        ),
        contentType,
        mode: "partial",
        startByte,
        totalBytes,
      };
    }

    if (
      contentLengthHeader !== null &&
      (!/^\d+$/u.test(contentLengthHeader) ||
        !Number.isSafeInteger(contentLength) ||
        contentLength !== photo.sizeBytes)
    ) {
      await cancelResponseBody(response);
      throw new PhotoSourceError(
        "invalid-response",
        `Mismatched full response for photo ${photo.id}`,
      );
    }

    return {
      body: exactResponseBody(
        response.body as ReadableStream<Uint8Array>,
        photo.sizeBytes,
        photo.id,
        signal,
      ),
      contentType,
      mode: "full",
      startByte: 0,
      totalBytes: photo.sizeBytes,
    };
  }

  async #refreshOriginUrl(
    photo: PhotoDescriptor,
    signal?: AbortSignal,
  ): Promise<URL> {
    const page = await this.#listAlbumPage(
      photo.albumId,
      photo.page,
      ALBUM_PAGE_SIZE,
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

    if (
      refreshed.albumPictureId !== photo.albumPictureId ||
      refreshed.sourceHash !== photo.sourceHash ||
      refreshed.sizeBytes !== photo.sizeBytes ||
      refreshed.width !== photo.width ||
      refreshed.height !== photo.height
    ) {
      throw new PhotoSourceError(
        "invalid-response",
        `Photo ${photo.id} changed identity while refreshing its URL`,
      );
    }

    this.#origins.set(`${photo.albumId}:${photo.id}`, {
      albumPictureId: refreshed.albumPictureId,
      height: refreshed.height,
      sizeBytes: refreshed.sizeBytes,
      sourceHash: refreshed.sourceHash,
      url: refreshed.originUrl,
      width: refreshed.width,
    });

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
        redirect: "manual",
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
        redirect: "manual",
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
      await cancelResponseBody(response);
      throw responseError(response, "PhotoPlus metadata request");
    }

    return response;
  }
}
