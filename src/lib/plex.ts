import {
  PLEX_CLIENT_IDENTIFIER,
  PLEX_SERVER_MACHINE_ID,
  PLEX_TV_RESOURCES_URL,
} from "@/constants/plex";

type PlexConnection = { protocol: string; uri: string; local: boolean; relay: boolean };
type PlexResource = { clientIdentifier: string; provides: string; connections: PlexConnection[] };

function plexHeaders(auth: boolean): HeadersInit {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Plex-Client-Identifier": PLEX_CLIENT_IDENTIFIER,
  };
  if (!auth) return headers;
  const token = process.env.PLEX_TOKEN;
  if (!token) throw new Error("PLEX_TOKEN is not set");
  return { ...headers, "X-Plex-Token": token };
}

/**
 * Overall limit for one chain of Plex requests. Vercel kills the function at 10 s, which skips
 * the callers' catch blocks, so each chain must give up first: see watch-history.ts.
 */
export const PLEX_HISTORY_DEADLINE_MS = 6000;

/** Limit for the follow-up film metadata request, which runs after the history chain. */
export const PLEX_METADATA_DEADLINE_MS = 3000;

/** How long a candidate address gets to answer before it is ruled out. */
const PLEX_PROBE_TIMEOUT_MS = 2500;

async function plexJson<T>(url: string, signal: AbortSignal, auth = true): Promise<T> {
  const response = await fetch(url, { headers: plexHeaders(auth), signal });
  if (!response.ok)
    throw new Error(`Plex responded ${response.status} for ${new URL(url).pathname}`);
  return (await response.json()) as T;
}

/** Lower is tried first: Plex's own plex.direct addresses, then other direct ones, then relay. */
function connectionRank(connection: PlexConnection): number {
  if (connection.relay) return 2;
  try {
    return new URL(connection.uri).hostname.endsWith(".plex.direct") ? 0 : 1;
  } catch {
    return 1;
  }
}

/** Resolves to the address if the NAS's own server answers there. /identity needs no token. */
async function probe(uri: string, signal: AbortSignal): Promise<string> {
  const identity = await plexJson<{ MediaContainer: { machineIdentifier?: string } }>(
    `${uri}/identity`,
    AbortSignal.any([signal, AbortSignal.timeout(PLEX_PROBE_TIMEOUT_MS)]),
    false,
  );
  if (identity.MediaContainer.machineIdentifier !== PLEX_SERVER_MACHINE_ID)
    throw new Error(`A different server answered at ${uri}`);
  return uri;
}

/**
 * Resolves the NAS's current public address via plex.tv, so a changed home IP never breaks the
 * site. plex.tv can also list addresses only the owner's own devices can reach (a custom domain
 * that points at a private VPN, for one), so every candidate is probed at once and the
 * best-ranked one that answers wins.
 */
export async function getPlexServerUrl(signal: AbortSignal): Promise<string> {
  const resources = await plexJson<PlexResource[]>(PLEX_TV_RESOURCES_URL, signal);
  const server = resources.find(
    (resource) =>
      resource.provides === "server" && resource.clientIdentifier === PLEX_SERVER_MACHINE_ID,
  );
  if (!server) throw new Error("Plex server not found in plex.tv resources");

  const candidates = server.connections
    .filter((connection) => connection.protocol === "https" && !connection.local)
    .toSorted((a, b) => connectionRank(a) - connectionRank(b));
  if (candidates.length === 0) throw new Error("Plex server has no remote connection");

  const probes = candidates.map(({ uri }) => probe(uri, signal));
  // The loop below returns at the first success; later probes that fail must not go unhandled.
  for (const pending of probes) pending.catch(() => {});
  for (const pending of probes) {
    try {
      return await pending;
    } catch {
      // Unreachable from here; take the next-best address.
    }
  }
  throw new Error("No Plex server address answered");
}

/** Fetches a JSON endpoint on the server and unwraps Plex's MediaContainer envelope. */
export async function getPlexContainer<T>(
  serverUrl: string,
  path: string,
  signal: AbortSignal,
): Promise<T> {
  const json = await plexJson<{ MediaContainer: T }>(`${serverUrl}${path}`, signal);
  return json.MediaContainer;
}
