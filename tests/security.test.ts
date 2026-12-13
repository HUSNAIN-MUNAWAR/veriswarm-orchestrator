import test from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { createApiSecurityConfig, isAuthorizedApiRequest, isLoopbackHost } from "../apps/api/src/security.ts";

function request(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

test("API security defaults to loopback and rejects public binding without a token", () => {
  assert.equal(createApiSecurityConfig({}).bindHost, "127.0.0.1");
  assert.throws(() => createApiSecurityConfig({ VERISWARM_BIND_HOST: "0.0.0.0" }), /API_TOKEN/);
  assert.doesNotThrow(() => createApiSecurityConfig({ VERISWARM_BIND_HOST: "0.0.0.0", VERISWARM_API_TOKEN: "local-secret" }));
  assert.equal(isLoopbackHost("[::1]"), true);
  assert.equal(isLoopbackHost("192.168.1.10"), false);
});

test("configured API token uses bearer authentication and rejects near misses", () => {
  const config = createApiSecurityConfig({ VERISWARM_API_TOKEN: "local-secret" });
  assert.equal(isAuthorizedApiRequest(request({ authorization: "Bearer local-secret" }), config), true);
  assert.equal(isAuthorizedApiRequest(request({ authorization: "bearer local-secret" }), config), true);
  assert.equal(isAuthorizedApiRequest(request({ authorization: "Bearer local-secret-typo" }), config), false);
  assert.equal(isAuthorizedApiRequest(request({}), config), false);
});
