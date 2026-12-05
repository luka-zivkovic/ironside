import { readdir, readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFile(new URL(path, root), "utf8");
const exists = (path: string) => stat(new URL(path, root)).then(() => true, () => false);

/** Every `.ts` file under a directory of the repository, recursively. */
const sourceFiles = async (dir: string): Promise<string[]> => {
  const entries = await readdir(new URL(dir, root), { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const path = `${dir}${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(`${path}/`);
    return Promise.resolve(entry.name.endsWith(".ts") ? [path] : []);
  }));
  return nested.flat();
};

/** The text of every source file the API, the worker and the packages run. */
const codeText = async () => {
  const packages = (await readdir(new URL("packages/", root), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/src/`);
  const dirs = ["apps/api/src/", "apps/worker/src/", ...packages];
  const files = (await Promise.all(dirs.map(async (dir) => ((await exists(dir)) ? sourceFiles(dir) : [])))).flat();
  return (await Promise.all(files.map(read))).join("\n");
};

const composeFiles = ["deploy/coolify.yaml", "deploy/self-host/compose.yaml", "docker-compose.yml"];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Read from the environment in code, as `env.NAME`, `process.env.NAME` or `env["NAME"]`. */
const readByCode = (code: string, name: string) =>
  new RegExp(`env(?:\\.${escape(name)}\\b|\\[["']${escape(name)}["']\\])`).test(code);

/** Set or interpolated in a Compose file: `NAME:`, `- NAME` or `${NAME`. */
const namedInCompose = (compose: string, name: string) =>
  new RegExp(`(?:^|\\s)(?:- )?${escape(name)}(?::|\\s*$)|\\$\\{${escape(name)}[:?}-]`, "m").test(compose);

/** Upper-case names with an underscore that the guide writes in backticks, alone or as `NAME=value`. */
const backtickedNames = (guide: string) =>
  [...new Set([...guide.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)].map(([, name = ""]) => name))];

/** Code constants the guide names, which are not environment variables. */
const CONSTANTS = ["MAX_REQUEST_BODY_BYTES"];

/** GitHub's anchor for a heading. */
const slug = (heading: string) =>
  heading.trim().toLowerCase().replace(/`/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-");

const anchors = (markdown: string) =>
  new Set([...markdown.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading = ""]) => slug(heading)));

describe("docs/production.md", () => {
  it("names only variables the code reads or a Compose file sets", async () => {
    const guide = await read("docs/production.md");
    const code = await codeText();
    const compose = (await Promise.all(composeFiles.map(read))).join("\n");
    const names = backtickedNames(guide);

    expect(backtickedNames("Set `AUTH_X=false`, then `AUTH_Y`.")).toEqual(["AUTH_X", "AUTH_Y"]);
    // A sanity floor: the guide's tables name well over this many.
    expect(names.length).toBeGreaterThan(30);
    const unknown = names.filter(
      (name) => !CONSTANTS.includes(name) && !readByCode(code, name) && !namedInCompose(compose, name)
    );
    expect(unknown).toEqual([]);
    for (const name of CONSTANTS.filter((name) => names.includes(name))) {
      expect(code).toMatch(new RegExp(`const ${name}\\b`));
    }
  });

  it("maps each secret to the names the self-host bundle and Coolify give it", async () => {
    const guide = await read("docs/production.md");
    const bundle = await read("deploy/self-host/compose.yaml");
    const coolify = await read("deploy/coolify.yaml");
    const rows = [...guide.matchAll(/^\| (.+?) \| `(IRONSIDE_[A-Z0-9_]+)` \| `(SERVICE_[A-Z0-9_]+)` \|$/gm)];

    expect(rows.length).toBe(7);
    for (const [, codeCell = "", bundleName = "", coolifyName = ""] of rows) {
      const codeName = /`([A-Z][A-Z0-9_]+)`/.exec(codeCell)?.[1] ?? "";
      // Each row's two names feed the same code variable in their own file.
      const fed = (compose: string, name: string) =>
        compose.split("\n").some((line) => line.includes(`${codeName}:`) && line.includes(`\${${name}`));
      expect(fed(bundle, bundleName), `${bundleName} sets ${codeName}`).toBe(true);
      expect(fed(coolify, coolifyName), `${coolifyName} sets ${codeName}`).toBe(true);
    }
  });

  it("names only metrics the API or the worker exports", async () => {
    const guide = await read("docs/production.md");
    const exported = [
      ...(await read("apps/api/src/metrics.ts")).matchAll(/name: "(ironside_\w+)"/g),
      ...(await read("apps/worker/src/metrics.ts")).matchAll(/name: "(ironside_\w+)"/g)
    ].map(([, name]) => name);
    const named = [...new Set([...guide.matchAll(/\b(ironside_[a-z_]+)\b/g)].map(([, name = ""]) => name))];

    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((name) => !exported.includes(name))).toEqual([]);
  });

  it("cites only files that exist, and links only to headings that exist", async () => {
    const guide = await read("docs/production.md");
    const paths = [
      ...new Set(
        [...guide.matchAll(/`((?:apps|packages|deploy|spec|docs|load)\/[\w./-]+)`/g)].map(([, path = ""]) => path)
      )
    ];
    expect(paths.length).toBeGreaterThan(20);
    const missing = [];
    for (const path of paths) if (!(await exists(path))) missing.push(path);
    expect(missing).toEqual([]);

    const broken = [];
    const docs = new URL("docs/production.md", root);
    for (const [, target = ""] of guide.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      const [file = "", anchor] = target.split("#");
      const linked = new URL(file, docs);
      if (!(await stat(linked).then(() => true, () => false))) {
        broken.push(target);
        continue;
      }
      if (anchor && (file === "" || file.endsWith(".md")) && !anchors(await readFile(linked, "utf8")).has(anchor)) broken.push(target);
    }
    expect(broken).toEqual([]);
  });

  it("is linked from the README and the self-hosting guide", async () => {
    expect(await read("README.md")).toContain("](./docs/production.md)");
    expect(await read("docs/self-hosting.md")).toContain("](production.md)");
  });
});
