import type { Readable } from "node:stream";

export type PhotoSourceErrorCode =
  | "access-denied"
  | "invalid-response"
  | "not-found"
  | "rate-limited"
  | "transient";

export class PhotoSourceError extends Error {
  readonly code: PhotoSourceErrorCode;
  readonly #retryable: boolean | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    code: PhotoSourceErrorCode,
    message: string,
    options: {
      cause?: unknown;
      retryable?: boolean | undefined;
      retryAfterMs?: number | undefined;
    } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "PhotoSourceError";
    this.code = code;
    this.#retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
  }

  get retryable(): boolean {
    return (
      this.#retryable ??
      (this.code === "rate-limited" || this.code === "transient")
    );
  }
}

export interface AlbumDescriptor {
  id: number;
  name: string;
  photoCount: number;
}

export interface PhotoDescriptor {
  albumDate?: string | undefined;
  albumId: number;
  albumName: string;
  albumPictureId: number;
  apiExifTimestampSeconds?: number | undefined;
  sourceHash: string;
  height: number;
  id: number;
  name: string;
  page: number;
  rank: number;
  sizeBytes: number;
  width: number;
}

export interface DiscoveredActivity {
  albums: AlbumDescriptor[];
  photos: PhotoDescriptor[];
}

export interface OpenedPhoto {
  body: Readable;
  contentType: string | undefined;
  mode: "full" | "partial";
  startByte: number;
  totalBytes: number;
}

export interface PhotoSource {
  discover(
    activityNo: number,
    signal?: AbortSignal,
    maximumPhotos?: number,
  ): Promise<DiscoveredActivity>;
  open(
    photo: PhotoDescriptor,
    offset: number,
    signal?: AbortSignal,
  ): Promise<OpenedPhoto>;
}
