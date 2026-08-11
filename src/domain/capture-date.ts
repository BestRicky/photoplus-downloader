export type CaptureDateSource =
  | "DateTimeOriginal"
  | "CreateDate"
  | "api_exif_timestamp"
  | "album_date"
  | "unknown";

export interface CaptureDateInput {
  dateTimeOriginal?: string | Date | undefined;
  createDate?: string | Date | undefined;
  apiExifTimestampSeconds?: number | undefined;
  albumDate?: string | undefined;
  eventTimeZone?: string | undefined;
}

export interface CaptureDateSelection {
  date: string;
  source: CaptureDateSource;
}

const EXIF_DATE_PATTERN =
  /^(?<year>\d{4}):(?<month>\d{2}):(?<day>\d{2})[ T](?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})/u;
const ISO_DATE_PATTERN = /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u;

function isCalendarDate(year: string, month: string, day: string): boolean {
  const yearNumber = Number(year);
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  const candidate = new Date(Date.UTC(yearNumber, monthNumber - 1, dayNumber));

  return (
    yearNumber > 0 &&
    candidate.getUTCFullYear() === yearNumber &&
    candidate.getUTCMonth() === monthNumber - 1 &&
    candidate.getUTCDate() === dayNumber
  );
}

function dateFromExifString(value: string): string | undefined {
  const match = EXIF_DATE_PATTERN.exec(value.trim());

  if (!match?.groups) {
    return undefined;
  }

  const { year, month, day, hour, minute, second } = match.groups;

  if (!year || !month || !day || !hour || !minute || !second) {
    return undefined;
  }

  return isCalendarDate(year, month, day) &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59
    ? `${year}-${month}-${day}`
    : undefined;
}

function dateFromIsoDate(value: string): string | undefined {
  const match = ISO_DATE_PATTERN.exec(value.trim());

  if (!match?.groups) {
    return undefined;
  }

  const { year, month, day } = match.groups;

  if (!year || !month || !day) {
    return undefined;
  }

  return isCalendarDate(year, month, day)
    ? `${year}-${month}-${day}`
    : undefined;
}

function dateFromUnixSeconds(
  value: number,
  timeZone: string,
): string | undefined {
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }

  const instant = new Date(value * 1_000);

  if (Number.isNaN(instant.getTime())) {
    return undefined;
  }

  let parts: Intl.DateTimeFormatPart[];

  try {
    parts = new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      month: "2-digit",
      timeZone,
      year: "numeric",
    }).formatToParts(instant);
  } catch {
    return undefined;
  }
  const part = (type: Intl.DateTimeFormatPartTypes): string | undefined =>
    parts.find((candidate) => candidate.type === type)?.value;
  const year = part("year");
  const month = part("month");
  const day = part("day");

  return year &&
    month &&
    day &&
    /^\d{4}$/u.test(year) &&
    isCalendarDate(year, month, day)
    ? `${year}-${month}-${day}`
    : undefined;
}

export function chooseCaptureDate(
  input: CaptureDateInput,
): CaptureDateSelection | undefined {
  const embeddedDates = [
    ["DateTimeOriginal", input.dateTimeOriginal],
    ["CreateDate", input.createDate],
  ] as const;

  for (const [source, value] of embeddedDates) {
    if (typeof value !== "string") {
      continue;
    }

    const date = dateFromExifString(value);

    if (date) {
      return { date, source };
    }
  }

  if (input.apiExifTimestampSeconds !== undefined) {
    const date = dateFromUnixSeconds(
      input.apiExifTimestampSeconds,
      input.eventTimeZone ?? "Asia/Shanghai",
    );

    if (date) {
      return { date, source: "api_exif_timestamp" };
    }
  }

  if (input.albumDate) {
    const date = dateFromIsoDate(input.albumDate);

    if (date) {
      return { date, source: "album_date" };
    }
  }

  return undefined;
}
