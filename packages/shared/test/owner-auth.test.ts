import { describe, expect, it } from "vitest";
import { ownerLoginRequestSchema, ownerPasswordSchema } from "../src/index.js";

describe("ownerPasswordSchema", () => {
  it("counts UTF-16 code units, so a password of 6 emoji still logs in", () => {
    const password = "😀".repeat(6);
    expect(password.length).toBe(12);
    expect(ownerPasswordSchema.safeParse(password).success).toBe(true);
    expect(ownerLoginRequestSchema.safeParse({ username: "owner", password }).success).toBe(true);
  });

  it("rejects fewer than 12 and more than 256 code units", () => {
    expect(ownerPasswordSchema.safeParse("a".repeat(11)).success).toBe(false);
    expect(ownerPasswordSchema.safeParse("a".repeat(12)).success).toBe(true);
    expect(ownerPasswordSchema.safeParse("a".repeat(256)).success).toBe(true);
    expect(ownerPasswordSchema.safeParse("a".repeat(257)).success).toBe(false);
    expect(ownerPasswordSchema.safeParse("😀".repeat(128)).success).toBe(true);
    expect(ownerPasswordSchema.safeParse("😀".repeat(129)).success).toBe(false);
  });

  it("reports the same issues as a string min and max", () => {
    expect(ownerPasswordSchema.safeParse("short").error?.issues).toEqual([
      {
        origin: "string",
        code: "too_small",
        minimum: 12,
        inclusive: true,
        path: [],
        message: "Too small: expected string to have >=12 characters"
      }
    ]);
    expect(ownerPasswordSchema.safeParse("a".repeat(257)).error?.issues).toEqual([
      {
        origin: "string",
        code: "too_big",
        maximum: 256,
        inclusive: true,
        path: [],
        message: "Too big: expected string to have <=256 characters"
      }
    ]);
    expect(ownerPasswordSchema.safeParse(12).error?.issues[0]?.code).toBe("invalid_type");
  });
});
