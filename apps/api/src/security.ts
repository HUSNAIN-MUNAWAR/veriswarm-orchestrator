import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";

export const MAX_JSON_BODY_BYTES = 1_048_576;

export type ApiSecurityConfig = {
  bindHost: string;
  apiToken?: string;
  corsOrigin?: string;
};

export function createApiSecurityConfig(env: NodeJS.ProcessEnv = process.env): ApiSecurityConfig {
  const bindHost = env.VERISWARM_BIND_HOST?.trim() || "127.0.0.1";
  const apiToken = env.VERISWARM_API_TOKEN?.trim() || undefined;
  if (!apiToken && !isLoopbackHost(bindHost)) {
    throw new Error("VERISWARM_API_TOKEN is required when VERISWARM_BIND_HOST is not loopback");
  }
  const corsOrigin = env.VERISWARM_CORS_ORIGIN?.trim() || undefined;
  return { bindHost, apiToken, corsOrigin };
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function isAuthorizedApiRequest(request: IncomingMessage, config: ApiSecurityConfig): boolean {
  if (!config.apiToken) return true;
  const header = getHeader(request.headers, "authorization");
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match?.[1]) return false;
  return secretsEqual(match[1].trim(), config.apiToken);
}

export function corsHeaders(request: IncomingMessage, config: ApiSecurityConfig): Record<string, string> {
  const origin = getHeader(request.headers, "origin");
  if (!origin || !config.corsOrigin || origin !== config.corsOrigin) return { vary: "Origin" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "content-type, authorization",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    vary: "Origin"
  };
}

function getHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function secretsEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}
