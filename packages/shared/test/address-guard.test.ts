import { describe, expect, it } from "vitest";
import {
  NonPublicAddressError,
  allowPrivateImportExportDestinations,
  assertPublicHttpDestination
} from "../src/address-guard.js";

describe("allowPrivateImportExportDestinations", () => {
  it("allows private destinations when ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS is unset, empty or true", () => {
    expect(allowPrivateImportExportDestinations(undefined)).toBe(true);
    expect(allowPrivateImportExportDestinations("")).toBe(true);
    expect(allowPrivateImportExportDestinations(" true ")).toBe(true);
  });

  it("refuses them when it is false", () => {
    expect(allowPrivateImportExportDestinations("false")).toBe(false);
  });

  it("rejects any other value, so a typo cannot change the setting", () => {
    for (const value of ["TRUE", "0", "no", "flase"]) {
      expect(() => allowPrivateImportExportDestinations(value), value).toThrow(
        /ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS must be true or false/
      );
    }
  });
});

describe("assertPublicHttpDestination", () => {
  it("refuses an address in the URL that is private or reserved", async () => {
    for (const url of ["http://169.254.169.254/latest", "http://10.0.0.5:9000", "https://[::1]/", "http://localhost:8123"]) {
      await expect(assertPublicHttpDestination(url), url).rejects.toThrow(NonPublicAddressError);
    }
  });

  it("accepts a public address", async () => {
    await expect(assertPublicHttpDestination("https://8.8.8.8/")).resolves.toBeUndefined();
  });
});
