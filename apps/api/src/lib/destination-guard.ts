import { assertPublicHttpDestination, NonPublicAddressError } from "@ironside/shared";

export interface DestinationIssue {
  code: "custom";
  path: string[];
  message: string;
}

/**
 * The 400 issue for an import or export URL a user saves when
 * ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS is false: the URL's host is a
 * private or reserved address, or resolves to one. Anything else, a host
 * that does not resolve included, is accepted. The check is advisory, so the
 * user hears about a refused address when saving: a hostname can resolve
 * differently later, and the worker checks the address of every connection
 * it makes. The message leaves out the address a hostname resolved to, so
 * saving cannot be used to look up the instance's internal names.
 */
export async function nonPublicDestinationIssue(field: string, url: string): Promise<DestinationIssue | null> {
  try {
    await assertPublicHttpDestination(url);
    return null;
  } catch (error) {
    if (!(error instanceof NonPublicAddressError)) return null;
    return {
      code: "custom",
      path: [field],
      message: "destination URL resolves to a non-public address; this instance does not allow private or reserved addresses"
    };
  }
}
