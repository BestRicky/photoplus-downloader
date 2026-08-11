const ACTIVITY_NUMBER = /^\d{6,12}$/u;
const ACTIVITY_PATH = /^\/live\/(?:pc\/)?(?<activityNo>\d{6,12})\/?$/u;

function toActivityNumber(value: string): number {
  const activityNo = Number(value);

  if (!Number.isSafeInteger(activityNo) || activityNo <= 0) {
    throw new Error("PhotoPlus activity number is outside the safe range");
  }

  return activityNo;
}

export function parseActivityReference(reference: string): number {
  const trimmed = reference.trim();

  if (ACTIVITY_NUMBER.test(trimmed)) {
    return toActivityNumber(trimmed);
  }

  let url: URL;

  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      "Expected a PhotoPlus activity number or https://live.photoplus.cn/live/... URL",
    );
  }

  if (url.protocol !== "https:" || url.hostname !== "live.photoplus.cn") {
    throw new Error(
      "Only public HTTPS URLs on live.photoplus.cn are supported",
    );
  }

  const match = ACTIVITY_PATH.exec(url.pathname);

  if (!match?.groups?.activityNo) {
    throw new Error("The URL does not contain a supported PhotoPlus activity");
  }

  return toActivityNumber(match.groups.activityNo);
}
