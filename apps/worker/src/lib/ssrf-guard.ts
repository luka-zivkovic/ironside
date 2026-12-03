import { lookup as lookupCallback, type LookupAddress, type LookupAllOptions, type LookupOptions } from "node:dns";
import { Agent as HttpAgent, type ClientRequestArgs } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { assertPublicHttpDestination, isPrivateOrReservedAddress, NonPublicAddressError } from "@ironside/shared";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";

/**
 * Keeps server-side requests to a customer-supplied URL from reaching
 * loopback/link-local/private/internal network ranges. The address rules and
 * the once-per-run check live in @ironside/shared (address-guard.ts), which
 * the API uses too; this module checks each connection the worker makes.
 *
 * Webhook and OTLP forward deliveries always send through `publicFetch`. The
 * LangFuse and LangSmith importers send through it, and S3 exports connect
 * through `createGuardedAgents`, when ALLOW_PRIVATE_IMPORT_EXPORT_DESTINATIONS
 * is false; when it is true (the default, for self-hosted installs whose
 * bundled MinIO or LangFuse is on a private network) they connect as before.
 */
export { assertPublicHttpDestination, isPrivateOrReservedAddress, NonPublicAddressError };

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;
type LookupAll = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
) => void;

export interface GuardedFetchOptions {
  /** Resolves a hostname to all its addresses; `dns.lookup` by default. Tests inject answers. */
  lookupAll?: LookupAll;
  /** Whether a connection to `address` is refused; the private and reserved ranges by default. */
  isBlockedAddress?: (address: string) => boolean;
}

/**
 * A fetch whose connections go only to public addresses. The check runs when
 * the socket connects, on the addresses it connects to: a hostname is
 * resolved once, every address in the answer is checked (one non-public
 * address refuses the connection, as in assertPublicHttpDestination), and
 * the socket connects to those same addresses, so the checked address is the
 * one used. TLS still verifies the certificate against the hostname. An IP
 * address in the URL is checked directly, since it is never resolved.
 *
 * A refused connection rejects with NonPublicAddressError. Pooled
 * connections were checked when they were opened. HTTP/2 stays off, as in
 * Node's built-in fetch. Only string and URL inputs are accepted.
 */
export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  const isBlocked = options.isBlockedAddress ?? isPrivateOrReservedAddress;
  const connector = buildConnector({ lookup: createGuardedLookup(options), allowH2: false });
  const dispatcher = new Agent({
    allowH2: false,
    connect: (connectOptions, callback) => {
      // A literal address is never passed to lookup.
      const literal = connectOptions.hostname.replace(/^\[|\]$/g, "");
      if (isIP(literal) !== 0 && isBlocked(literal)) {
        callback(new NonPublicAddressError(literal), null);
        return;
      }
      connector(connectOptions, callback);
    }
  });

  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof input !== "string" && !(input instanceof URL)) {
      throw new TypeError("publicFetch accepts a URL string or URL only");
    }
    try {
      return (await undiciFetch(input, { ...(init as object), dispatcher } as Parameters<typeof undiciFetch>[1])) as unknown as Response;
    } catch (error) {
      // fetch reports every connection failure as "fetch failed"; surface the refusal itself.
      if (error instanceof TypeError && error.cause instanceof NonPublicAddressError) throw error.cause;
      throw error;
    }
  }) as typeof fetch;
}

/**
 * The `lookup` a guarded socket connects with: resolves the hostname once,
 * refuses the whole answer when any address in it is refused, and otherwise
 * answers with those same addresses, as a list or as the first one,
 * depending on what the caller asked for (`all`; Node asks for a list when
 * it tries several addresses in turn).
 */
export function createGuardedLookup(
  options: GuardedFetchOptions = {}
): (hostname: string, lookupOptions: LookupOptions, callback: LookupCallback) => void {
  const lookupAll: LookupAll =
    options.lookupAll ?? ((hostname, lookupOptions, callback) => lookupCallback(hostname, lookupOptions, callback));
  const isBlocked = options.isBlockedAddress ?? isPrivateOrReservedAddress;
  return (hostname, lookupOptions, callback) => {
    lookupAll(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) return callback(error, []);
      const blocked = addresses.find((entry) => isBlocked(entry.address));
      if (blocked) return callback(new NonPublicAddressError(blocked.address), []);
      if (addresses.length === 0) {
        return callback(Object.assign(new Error(`no addresses found for ${hostname}`), { code: "ENOTFOUND" }), []);
      }
      if (lookupOptions.all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/**
 * The fetch webhook and OTLP forward deliveries use, and the importers when
 * private destinations are not allowed: see createGuardedFetch.
 * It connects directly, ignoring HTTP_PROXY and NODE_USE_ENV_PROXY, since a
 * proxy would make the connection-time check meaningless.
 */
export const publicFetch: typeof fetch = createGuardedFetch();

/**
 * publicFetch's transport with no address refused: what the runners send
 * with under their test-only `allowPrivateDestinations`, so tests against a
 * local server exercise the same fetch as production.
 */
export const anyAddressFetch: typeof fetch = createGuardedFetch({ isBlockedAddress: () => false });

export interface GuardedAgents {
  httpAgent: HttpAgent;
  httpsAgent: HttpsAgent;
}

/**
 * Node http and https agents whose connections go only to public addresses,
 * for clients that take an agent rather than a fetch, such as the AWS SDK's
 * S3 client. A hostname is resolved by the guarded lookup, as in
 * createGuardedFetch, and the socket connects to the addresses it checked. An
 * IP address in the URL is never passed to a lookup, so it is checked before
 * the agent connects. A refused connection fails the request with
 * NonPublicAddressError. The agents connect directly, never through a proxy.
 */
export function createGuardedAgents(options: GuardedFetchOptions = {}): GuardedAgents {
  const isBlocked = options.isBlockedAddress ?? isPrivateOrReservedAddress;
  const lookup = createGuardedLookup(options);
  const refusedLiteral = (host: string | null | undefined): NonPublicAddressError | undefined => {
    const literal = (host ?? "").replace(/^\[|\]$/g, "");
    return isIP(literal) !== 0 && isBlocked(literal) ? new NonPublicAddressError(literal) : undefined;
  };

  // Node's agents open every socket through createConnection.
  const guarded = <T extends HttpAgent>(agent: T): T => {
    const createConnection = agent.createConnection.bind(agent);
    agent.createConnection = (connectOptions: ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void) => {
      const refused = refusedLiteral(connectOptions.host);
      if (!refused) return createConnection(connectOptions, callback);
      // The agent fails the request with the error given to the callback.
      callback?.(refused, undefined as unknown as Duplex);
      return undefined;
    };
    return agent;
  };

  // keepAlive and maxSockets match the AWS SDK's own default agents.
  return {
    httpAgent: guarded(new HttpAgent({ keepAlive: true, maxSockets: 50, lookup })),
    httpsAgent: guarded(new HttpsAgent({ keepAlive: true, maxSockets: 50, lookup }))
  };
}
