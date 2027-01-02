export const TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface VerifyTurnstileParams {
  readonly secret: string;
  readonly token: string;
  readonly expectedHostname: string;
  readonly fetchFn?: FetchLike;
}

export async function verifyTurnstileToken(
  params: VerifyTurnstileParams,
): Promise<boolean> {
  if (
    params.secret.trim() === "" ||
    params.token.trim() === "" ||
    params.expectedHostname.trim() === ""
  ) {
    return false;
  }

  const requestInit: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      secret: params.secret,
      response: params.token,
    }).toString(),
  };

  try {
    const response = params.fetchFn
      ? await params.fetchFn(TURNSTILE_SITEVERIFY_URL, requestInit)
      : await fetch(TURNSTILE_SITEVERIFY_URL, requestInit);

    if (!response.ok) {
      return false;
    }

    const data: unknown = await response.json();
    return (
      typeof data === "object" &&
      data !== null &&
      "success" in data &&
      data.success === true &&
      "hostname" in data &&
      typeof data.hostname === "string" &&
      data.hostname.trim().toLowerCase() ===
        params.expectedHostname.trim().toLowerCase()
    );
  } catch {
    return false;
  }
}
