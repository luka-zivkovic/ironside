import { describe, expect, it } from "vitest";
import { loadConfig, optionalRubristUrl } from "../src/config.js";

describe("IRONSIDE_RUBRIST_URL", () => {
  it("is disabled when unset or blank", () => {
    expect(loadConfig({}).rubristUrl).toBeNull();
    expect(loadConfig({ IRONSIDE_RUBRIST_URL: "  " }).rubristUrl).toBeNull();
  });

  it("normalizes an absolute http(s) base, keeping a path prefix", () => {
    expect(loadConfig({ IRONSIDE_RUBRIST_URL: "https://rubrist.example.com/" }).rubristUrl).toBe(
      "https://rubrist.example.com"
    );
    expect(optionalRubristUrl(" http://localhost:5173/rubrist// ")).toBe("http://localhost:5173/rubrist");
  });

  it("rejects relative, non-http, credentialed, query, and fragment values at startup", () => {
    for (const value of [
      "rubrist.example.com",
      "/rubrist",
      "javascript:alert(1)",
      "ftp://rubrist.example.com",
      "https://user:pass@rubrist.example.com",
      "https://rubrist.example.com/?a=1",
      "https://rubrist.example.com/#x"
    ]) {
      expect(() => optionalRubristUrl(value), value).toThrow(/IRONSIDE_RUBRIST_URL/);
    }
  });
});

describe("DEFAULT_RATE_LIMIT_PER_MINUTE", () => {
  it("defaults to 300 and rejects a value that is not a positive integer at startup", () => {
    expect(loadConfig({}).defaultRateLimitPerMinute).toBe(300);
    expect(loadConfig({ DEFAULT_RATE_LIMIT_PER_MINUTE: "1200" }).defaultRateLimitPerMinute).toBe(1200);
    for (const value of ["", "lots", "0", "-5", "2.5"]) {
      expect(() => loadConfig({ DEFAULT_RATE_LIMIT_PER_MINUTE: value }), value).toThrow(
        /DEFAULT_RATE_LIMIT_PER_MINUTE must be a positive integer/
      );
    }
  });
});

describe("ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS", () => {
  it("allows private destinations when unset, refuses them when false, and stops startup on any other value", () => {
    expect(loadConfig({}).allowPrivateImportExportDestinations).toBe(true);
    expect(loadConfig({ ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: "true" }).allowPrivateImportExportDestinations).toBe(
      true
    );
    expect(loadConfig({ ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: "false" }).allowPrivateImportExportDestinations).toBe(
      false
    );
    expect(() => loadConfig({ ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: "0" })).toThrow(
      /ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS must be true or false/
    );
  });
});
