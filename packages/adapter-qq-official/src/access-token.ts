// SPDX-License-Identifier: MPL-2.0
/**
 * QQ Open Platform app access token provider.
 * Fetches, caches and refreshes the access token used by the OpenAPI and gateway.
 */

export interface AccessTokenOptions {
  appId: string;
  clientSecret: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  refreshSkewMs?: number;
}

interface TokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
  message?: unknown;
  code?: unknown;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

const DEFAULT_TOKEN_ENDPOINT = "https://bots.qq.com/app/getAppAccessToken";
const DEFAULT_TTL_MS = 7_200_000;
const DEFAULT_REFRESH_SKEW_MS = 60_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AccessTokenProvider {
  private readonly options: AccessTokenOptions;
  private cached: CachedToken | null = null;
  private inflight: Promise<string> | null = null;

  constructor(options: AccessTokenOptions) {
    this.options = options;
  }

  async get(): Promise<string> {
    const now = this.now();
    if (this.cached && now < this.cached.expiresAt) {
      return this.cached.token;
    }
    if (!this.inflight) {
      this.inflight = this.fetchToken().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  invalidate(): void {
    this.cached = null;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private redact(text: string): string {
    const secret = this.options.clientSecret;
    return secret.length > 0 ? text.split(secret).join("***") : text;
  }

  private async requestToken(): Promise<Response> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const endpoint = this.options.endpoint ?? DEFAULT_TOKEN_ENDPOINT;
    const body = JSON.stringify({
      appId: this.options.appId,
      clientSecret: this.options.clientSecret,
    });
    try {
      return await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    } catch (error) {
      throw new Error(`QQ access token request failed: ${this.redact(errorMessage(error))}`);
    }
  }

  private async parseResponse(response: Response): Promise<CachedToken> {
    const text = await response.text();
    let body: TokenResponse;
    try {
      body = JSON.parse(text) as TokenResponse;
    } catch {
      throw new Error(`QQ access token failed: HTTP ${response.status}, response is not JSON`);
    }
    const token = typeof body.access_token === "string" ? body.access_token : "";
    if (!response.ok || token.length === 0) {
      throw new Error(`QQ access token failed: HTTP ${response.status} ${this.redact(this.describeFailure(body, text))}`);
    }
    return { token, expiresAt: this.computeExpiresAt(body.expires_in) };
  }

  private describeFailure(body: TokenResponse, text: string): string {
    if (typeof body.message === "string" && body.message.length > 0) return body.message;
    if (typeof body.code === "number" || typeof body.code === "string") return String(body.code);
    return text.slice(0, 200);
  }

  private computeExpiresAt(expiresIn: unknown): number {
    const seconds = Number(expiresIn);
    const ttlMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_TTL_MS;
    const skewMs = this.options.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    return this.now() + Math.max(0, ttlMs - skewMs);
  }

  private async fetchToken(): Promise<string> {
    const { appId, clientSecret } = this.options;
    if (!appId || !clientSecret) {
      throw new Error("QQ access token requires appId and clientSecret");
    }
    const response = await this.requestToken();
    const cached = await this.parseResponse(response);
    this.cached = cached;
    return cached.token;
  }
}
