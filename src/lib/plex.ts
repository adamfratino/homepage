import {
  PLEX_CLIENT_IDENTIFIER,
  PLEX_SERVER_MACHINE_ID,
  PLEX_TV_RESOURCES_URL,
} from "@/constants/plex";

type PlexConnection = { protocol: string; uri: string; local: boolean; relay: boolean };
type PlexResource = { clientIdentifier: string; provides: string; connections: PlexConnection[] };

function plexHeaders(): HeadersInit {
  const token = process.env.PLEX_TOKEN;
  if (!token) throw new Error("PLEX_TOKEN is not set");
  return {
    Accept: "application/json",
    "X-Plex-Token": token,
    "X-Plex-Client-Identifier": PLEX_CLIENT_IDENTIFIER,
  };
}

/** Per-request limit, well inside the function's 10 s budget, so a hung connection fails fast. */
const PLEX_REQUEST_TIMEOUT_MS = 4000;

/** How long a candidate address gets to answer before the next one is tried. */
const PLEX_PROBE_TIMEOUT_MS = 2500;

async function plexJson<T>(url: string, timeoutMs = PLEX_REQUEST_TIMEOUT_MS): Promise<T> {
  const response = await fetch(url, {
    headers: plexHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok)
    throw new Error(`Plex responded ${response.status} for ${new URL(url).pathname}`);
  return (await response.json()) as T;
}

function isPlexDirect(connection: PlexConnection): boolean {
  return new URL(connection.uri).hostname.endsWith(".plex.direct");
}

/**
 * Resolves the NAS's current public address via plex.tv, so a changed home IP never breaks the
 * site. plex.tv can also list addresses only the owner's own devices can reach (a custom domain
 * that points at a private VPN, for one), so each candidate is probed and the first that answers
 * wins: Plex's own plex.direct addresses first, then any other direct address, then the relay.
 */
export async function getPlexServerUrl(): Promise<string> {
  const resources = await plexJson<PlexResource[]>(PLEX_TV_RESOURCES_URL);
  const server = resources.find(
    (resource) =>
      resource.provides === "server" && resource.clientIdentifier === PLEX_SERVER_MACHINE_ID,
  );
  if (!server) throw new Error("Plex server not found in plex.tv resources");

  const remote = server.connections.filter(
    (connection) => connection.protocol === "https" && !connection.local,
  );
  const candidates = [
    ...remote.filter((connection) => !connection.relay && isPlexDirect(connection)),
    ...remote.filter((connection) => !connection.relay && !isPlexDirect(connection)),
    ...remote.filter((connection) => connection.relay),
  ];
  if (candidates.length === 0) throw new Error("Plex server has no remote connection");

  for (const { uri } of candidates) {
    try {
      await plexJson(`${uri}/identity`, PLEX_PROBE_TIMEOUT_MS);
      return uri;
    } catch {
      // Unreachable from here; try the next address.
    }
  }
  throw new Error("No Plex server address answered");
}

/** Fetches a JSON endpoint on the server and unwraps Plex's MediaContainer envelope. */
export async function getPlexContainer<T>(serverUrl: string, path: string): Promise<T> {
  const json = await plexJson<{ MediaContainer: T }>(`${serverUrl}${path}`);
  return json.MediaContainer;
}
