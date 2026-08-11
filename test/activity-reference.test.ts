import { describe, expect, it } from "vitest";

import { parseActivityReference } from "../src/domain/activity-reference.js";

describe("parseActivityReference", () => {
  it("extracts the activity number from the public PhotoPlus URL", () => {
    expect(
      parseActivityReference("https://live.photoplus.cn/live/pc/123456/#/live"),
    ).toBe(123_456);
  });
});
