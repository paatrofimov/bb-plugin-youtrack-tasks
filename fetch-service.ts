/** Fetches from YouTrack or GitLab and turns a failed request into a message the user can act on. */
export async function fetchService(service: string, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    const cause = timedOut ? `no answer in ${timeoutMs / 1000} s` : error instanceof Error ? error.message : String(error);
    throw new Error(`${service} is unreachable (${cause}): check the network and VPN`);
  }
  if (response.ok) return response;
  const body = await response.text().catch(() => "");
  // A proxy in front of the service answers with its own HTML page: the request never reached the service.
  const fromProxy = /^\s*</.test(body);
  const reason =
    response.status === 401
      ? "the token is invalid or expired: set a new one in the plugin settings"
      : response.status === 403 && fromProxy
        ? "access is blocked before the service, usually because the VPN is off: connect it and refresh"
        : response.status === 403
          ? "the token has no access: check its scope"
          : response.status >= 500
            ? "the service is unavailable, try again later"
            : body.replace(/\s+/g, " ").slice(0, 200);
  throw new Error(`${service} ${response.status}: ${reason}`);
}
