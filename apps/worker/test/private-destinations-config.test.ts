import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

// Whole lines, so a commented-out line does not count.
const SETTING = /^ +ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: \$\{ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS:-true\}$/m;
// The bundle reads its own IRONSIDE_ name and the documented one.
const BUNDLE_SETTING =
  /^ +ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS: \$\{IRONSIDE_ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS:-\$\{ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS:-true\}\}$/m;

describe("private import and export destinations configuration", () => {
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

  it("passes the setting to both api and worker in every shipped Compose file, overridable without editing the file", async () => {
    const read = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), "utf8");
    // A top-level service's block, up to the next key that opens a block at the same indent.
    const service = (compose: string, name: string) => compose.split(`\n  ${name}:\n`)[1]?.split(/\n  [a-z]+:\n/)[0];

    // The Compose files list each variable a container gets, so a variable
    // set only in .env would never reach the process.
    const local = await read("docker-compose.yml");
    expect(service(local, "api")).toMatch(SETTING);
    expect(service(local, "worker")).toMatch(SETTING);

    // The bundle and the Coolify template give api and worker one shared environment.
    for (const [path, setting] of [
      ["deploy/self-host/compose.yaml", BUNDLE_SETTING],
      ["deploy/coolify.yaml", SETTING]
    ] as const) {
      const compose = await read(path);
      const shared = compose.split("x-ironside-environment: &ironside-environment\n")[1]?.split("\n\n")[0];
      expect(shared, path).toMatch(setting);
      for (const name of ["api", "worker"]) {
        expect(service(compose, name), `${path} ${name}`).toContain("<<: *ironside-environment");
        // A key after the merge would override the shared value.
        expect(service(compose, name), `${path} ${name}`).not.toContain("ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS");
      }
    }
  });
});
