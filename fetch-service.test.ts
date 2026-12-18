import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fetchService } from "./fetch-service.ts";

const responses: Record<string, [number, string]> = {
  "/ok": [200, "{}"],
  "/proxy403": [403, "<html>\r\n<head><title>403 Forbidden</title></head>\r\n<body><center>nginx</center></body>\r\n</html>"],
  "/token403": [403, '{"message":"403 Forbidden"}'],
  "/401": [401, '{"message":"401 Unauthorized"}'],
  "/502": [502, "<html>Bad Gateway</html>"],
  "/404": [404, '{"message":"404 Project Not Found"}'],
};

let server: http.Server;
let base = "";

before(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/hang") return;
    const [status, body] = responses[request.url ?? ""];
    response.writeHead(status);
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const failure = (path: string, timeoutMs = 5_000) =>
  fetchService("GitLab", `${base}${path}`, {}, timeoutMs).then(
    () => assert.fail("expected an error"),
    (error: Error) => error.message,
  );

test("returns a successful response", async () => {
  assert.equal((await fetchService("GitLab", `${base}/ok`, {}, 5_000)).status, 200);
});

test("403 page from a proxy points at the VPN", async () => {
  assert.equal(
    await failure("/proxy403"),
    "GitLab 403: access is blocked before the service, usually because the VPN is off: connect it and refresh",
  );
});

test("403 from the service points at the token scope", async () => {
  assert.equal(await failure("/token403"), "GitLab 403: the token has no access: check its scope");
});

test("401 asks for a new token", async () => {
  assert.equal(await failure("/401"), "GitLab 401: the token is invalid or expired: set a new one in the plugin settings");
});

test("5xx says the service is unavailable", async () => {
  assert.equal(await failure("/502"), "GitLab 502: the service is unavailable, try again later");
});

test("other statuses keep the service message", async () => {
  assert.equal(await failure("/404"), 'GitLab 404: {"message":"404 Project Not Found"}');
});

test("timeout says the service is unreachable", async () => {
  assert.equal(await failure("/hang", 200), "GitLab is unreachable (no answer in 0.2 s): check the network and VPN");
});

test("refused connection says the service is unreachable", async () => {
  const message = await fetchService("YouTrack", "http://127.0.0.1:1/", {}, 5_000).then(
    () => "",
    (error: Error) => error.message,
  );
  assert.match(message, /^YouTrack is unreachable \(.+\): check the network and VPN$/);
});
