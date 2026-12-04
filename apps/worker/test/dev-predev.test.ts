import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

interface PackageJson {
  name: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readPackage = async (dir: string): Promise<PackageJson> =>
  JSON.parse(await readFile(new URL(`../../../${dir}/package.json`, import.meta.url), "utf8"));

const workspaceDependencies = (pkg: PackageJson) =>
  Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter(([, version]) => version.startsWith("workspace:"))
    .map(([name]) => name);

const packageDirs = ["shared", "db", "clickhouse", "queue", "storage", "mappers", "pricing", "sdk"];

describe("api and worker dev startup", () => {
  // `tsx watch` loads workspace packages from their built dist/, so predev must build each one.
  it.each(["apps/api", "apps/worker"])("%s predev builds every workspace dependency", async (dir) => {
    const app = await readPackage(dir);
    expect(app.scripts?.predev).toBe(`pnpm --filter "${app.name}^..." build`);

    const packages = new Map(
      (await Promise.all(packageDirs.map((name) => readPackage(`packages/${name}`)))).map((pkg) => [pkg.name, pkg])
    );
    const seen = new Set<string>();
    const pending = workspaceDependencies(app);
    while (pending.length > 0) {
      const name = pending.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      const pkg = packages.get(name);
      expect(pkg, `${name} is not under packages/`).toBeDefined();
      expect(pkg?.scripts?.build, `${name} has no build script`).toBeDefined();
      pending.push(...workspaceDependencies(pkg!));
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});
