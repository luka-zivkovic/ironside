/**
 * Reads the shipped Compose files by indent rather than by key name, so a
 * service such as `otel-collector`, `clickhouse_keeper` or `minio2` counts like
 * any other. Blank lines and comments never end a block.
 */

/** The lines under `key` at `indent` spaces, up to the next key at that indent or less. */
export function yamlBlock(yaml: string, key: string, indent = 0): string | undefined {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${key}:`);
  if (start === -1) return undefined;
  const end = lines.findIndex(
    (line, index) => index > start && /^ *[^\s#]/.test(line) && line.search(/\S/) <= indent
  );
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

/** The names of every service under the top-level `services:` key. */
export function composeServiceNames(compose: string): string[] {
  const services = yamlBlock(compose, "services") ?? "";
  return [...services.matchAll(/^ {2}([^\s:#][^\s:]*):/gm)].map((match) => match[1] ?? "");
}

/** One service's block, up to the next service or top-level key. */
export function composeService(compose: string, name: string): string | undefined {
  const services = yamlBlock(compose, "services");
  return services === undefined ? undefined : yamlBlock(services, name, 2);
}
