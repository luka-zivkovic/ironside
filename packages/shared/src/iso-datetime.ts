import { z } from "zod";

// ISO 8601 date-times as Ironside has always accepted them: seconds and
// fractions are optional, so `2026-03-01T10:15Z` is valid. zod 4.6 changed
// `z.iso.datetime()` to require seconds whenever the time ends in `Z` or an
// offset (RFC 3339). Using it directly would reject inputs clients already
// send, and replaying raw batches stored under the old rule would dead-letter
// their events. The pattern below is zod 4.4's `datetime` pattern.
const date =
  "(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29" +
  "|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8])))";
const time = "(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?";
const offset = "[+-](?:[01]\\d|2[0-3]):[0-5]\\d";

const utcDateTime = new RegExp(`^${date}T${time}Z$`);
const offsetDateTime = new RegExp(`^${date}T${time}(?:Z|${offset})$`);

/**
 * Use instead of `z.iso.datetime()`. Takes the same `offset` option: without
 * it the time must end in `Z`; with it, `Z` or `±hh:mm`. Seconds are optional
 * either way.
 */
export function isoDateTime(options: { offset?: boolean } = {}) {
  return z.stringFormat("datetime", options.offset ? offsetDateTime : utcDateTime);
}
