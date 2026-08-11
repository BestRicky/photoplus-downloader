import path from "node:path";

export interface OutputPathInput {
  albumId: number;
  albumName: string;
  captureDate: string;
  extension: string;
  photoId: number;
  photoName: string;
  rank: number;
}

const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
const UNSAFE_CHARACTERS = /[<>:"/\\|?*\u0000-\u001f\u007f]/gu;
const DATE_DIRECTORY = /^(?:\d{4}-\d{2}-\d{2}|unknown-date)$/u;
const SAFE_EXTENSION = /^[a-z0-9]{1,10}$/u;
const MAX_SEGMENT_BYTES = 240;

function truncateUtf8(value: string, maximumBytes: number): string {
  let bytes = 0;
  let result = "";

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");

    if (bytes + characterBytes > maximumBytes) {
      break;
    }

    result += character;
    bytes += characterBytes;
  }

  return result;
}

function safeSegment(
  value: string,
  fallback: string,
  maximumBytes: number,
): string {
  const normalized = value
    .normalize("NFC")
    .replace(UNSAFE_CHARACTERS, "_")
    .replace(/^\.+/u, "")
    .replace(/[ .]+$/u, "")
    .trim();
  const available = truncateUtf8(normalized || fallback, maximumBytes);

  return WINDOWS_RESERVED_NAME.test(available) ? `${available}_` : available;
}

function originalStem(photoName: string): string {
  const finalSegment = photoName.split(/[\\/]/u).at(-1) ?? "photo";
  const extensionIndex = finalSegment.lastIndexOf(".");

  return extensionIndex > 0
    ? finalSegment.slice(0, extensionIndex)
    : finalSegment;
}

export function buildRelativeOutputPath(input: OutputPathInput): string {
  if (!DATE_DIRECTORY.test(input.captureDate)) {
    throw new Error(`Invalid capture date directory: ${input.captureDate}`);
  }

  const extension = input.extension.toLowerCase();

  if (!SAFE_EXTENSION.test(extension)) {
    throw new Error(`Invalid media extension: ${input.extension}`);
  }

  if (
    !Number.isSafeInteger(input.albumId) ||
    !Number.isSafeInteger(input.photoId) ||
    !Number.isSafeInteger(input.rank) ||
    input.albumId <= 0 ||
    input.photoId <= 0 ||
    input.rank <= 0
  ) {
    throw new Error("Album ID, photo ID, and rank must be positive integers");
  }

  const albumSuffix = `__album-${input.albumId}`;
  const album = `${safeSegment(
    input.albumName,
    "album",
    MAX_SEGMENT_BYTES - Buffer.byteLength(albumSuffix, "utf8"),
  )}${albumSuffix}`;
  const rank = String(input.rank).padStart(4, "0");
  const filenamePrefix = `${rank}__pic-${input.photoId}__`;
  const filenameSuffix = `.${extension}`;
  const photo = safeSegment(
    originalStem(input.photoName),
    "photo",
    MAX_SEGMENT_BYTES -
      Buffer.byteLength(filenamePrefix + filenameSuffix, "utf8"),
  );
  const filename = `${filenamePrefix}${photo}${filenameSuffix}`;

  return path.posix.join(input.captureDate, album, filename);
}
