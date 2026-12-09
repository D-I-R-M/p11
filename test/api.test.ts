import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handleRequest, type HttpRequest } from "../src/api";
import { putJourney } from "../src/store/repos";
import { PAGE } from "../src/web/page.generated";
import { HOUR_MS, addDays, istMidnight } from "../src/time";
import { FakeRail, NOW, TODAY, mkDeps, seedQuota, worldWithLateA } from "./fixtures";

const TOMORROW = addDays(TODAY, 1);
const legs = [
  { train: "12001", from: "XXX", to: "YYY", date: TOMORROW },
  { train: "22001", from: "YYY", to: "ZZZ", date: TOMORROW },
];

async function setup(rail: FakeRail | null = worldWithLateA()) {
  const m = mkDeps(rail);
  await seedQuota(m.db);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, ip = "1.2.3.4") =>
    handleRequest(m.deps, { method, path, body: body === undefined ? undefined : JSON.stringify(body), headers, ip } as HttpRequest);
  return { ...m, call };
}

describe("page", () => {
  it("generated page is in sync with src/web/index.html", () => {
    const html = readFileSync(new URL("../src/web/index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    expect(PAGE).toBe(html);
  });
  it("serves HTML with a per-request CSP nonce and security headers", async () => {
    const { call } = await setup();
    const a = await call("GET", "/");
    const b = await call("GET", "/");
    expect(a.status).toBe(200);
    expect(a.headers["content-type"]).toContain("text/html");
    const nonce = /nonce-([A-Za-z0-9+/=]+)/.exec(a.headers["content-security-policy"]!)![1]!;
    expect(a.body).toContain(`nonce="${nonce}"`);
    expect(a.body).not.toContain("{{NONCE}}");
    expect(a.headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(a.headers["x-content-type-options"]).toBe("nosniff");
    expect(b.headers["content-security-policy"]).not.toBe(a.headers["content-security-policy"]);
  });
  it("uses no inline event handlers or style attributes (CSP-safe)", () => {
    expect(PAGE).not.toMatch(/\son[a-z]+=/);
    expect(PAGE).not.toMatch(/\sstyle="/);
  });
});

describe("API", () => {
  it("reports health, including a missing provider", async () => {
    const { call } = await setup(null);
    const r = await call("GET", "/api/health");
    const j = JSON.parse(r.body);
    expect(r.status).toBe(200);
    expect(j.providerConfigured).toBe(false);
    expect(j.ok).toBe(false);
  });

  it("returns a train's halts for the journey form", async () => {
    const { call } = await setup();
    const r = await call("GET", "/api/trains/12001");
    const j = JSON.parse(r.body);
    expect(j.route.map((s: { code: string }) => s.code)).toEqual(["XXX", "MMM", "YYY"]);
    expect((await call("GET", "/api/trains/00000")).status).toBe(404);
  });

  it("answers an advice request with the risk and the alternative", async () => {
    const { call } = await setup();
    const r = await call("POST", "/api/advice", { legs });
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.connections[0].risk.pMiss).toBeGreaterThan(0.5);
    expect(j.connections[0].recommendation.train).toBe("22002");
  });

  it("rejects bad input without leaking internals", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/advice", { legs: [legs[0]] })).status).toBe(400);
    expect((await call("POST", "/api/advice", { legs: [{ ...legs[0], train: "<script>" }, legs[1]] })).status).toBe(400);
    expect((await call("POST", "/api/advice", { legs: [{ ...legs[0], date: "2026-02-30" }, legs[1]] })).status).toBe(400);
    expect((await call("POST", "/api/advice", { legs: [{ ...legs[0], date: "2030-01-01" }, { ...legs[1], date: "2030-01-01" }] })).status).toBe(400);
    const bad = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "{nope", headers: {} });
    expect(bad.status).toBe(400);
    const huge = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "x".repeat(9000), headers: {} });
    expect(huge.status).toBe(413);
    expect((await call("GET", "/nope")).status).toBe(404);
  });

  it("503s instead of inventing numbers when there is no provider", async () => {
    const { call } = await setup(null);
    const r = await call("POST", "/api/advice", { legs });
    expect(r.status).toBe(503);
  });

  it("creates, reads and deletes a watched journey with a capability token", async () => {
    const { call, db, notifier } = await setup();
    const c = await call("POST", "/api/journeys", { legs, email: "Rider@Example.com" });
    expect(c.status).toBe(201);
    const made = JSON.parse(c.body);
    expect(made.token.length).toBeGreaterThan(20);
    expect(c.body).not.toContain("rider@example.com"); // never echoed back
    // only the hash of the token is stored
    const raw = JSON.stringify(await db.query({ pk: "ACTIVEJ", index: "gsi1" }));
    expect(raw).not.toContain(made.token);
    expect(raw).toContain("tokenHash");
    expect(notifier).toBeDefined();

    const auth = { authorization: `Bearer ${made.token}` };
    const g = await call("GET", `/api/journeys/${made.id}`, undefined, auth);
    expect(g.status).toBe(200);
    expect(JSON.parse(g.body).email).toBe("r***@example.com");

    expect((await call("GET", `/api/journeys/${made.id}`)).status).toBe(404);
    expect((await call("GET", `/api/journeys/${made.id}`, undefined, { authorization: "Bearer " + "x".repeat(32) })).status).toBe(404);
    expect((await call("DELETE", `/api/journeys/${made.id}`, undefined, { authorization: "Bearer " + "x".repeat(32) })).status).toBe(404);

    expect((await call("DELETE", `/api/journeys/${made.id}`, undefined, auth)).status).toBe(200);
    expect((await call("GET", `/api/journeys/${made.id}`, undefined, auth)).status).toBe(404);
  });

  it("limits journey creation per address and per e-mail", async () => {
    const { call } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call("POST", "/api/journeys", { legs, email: "same@example.com" })).status);
    expect(statuses).toEqual([201, 201, 201, 429]);
  });

  it("refuses new journeys at capacity so the provider quota is protected", async () => {
    const { call, db } = await setup();
    for (let i = 0; i < 5; i++) {
      await putJourney(db, {
        id: `cap${i}xxxxxx`, legs, minTransferMin: 20, contact: { kind: "email", endpoint: "a@b.co" }, tokenHash: "00",
        createdAt: NOW, firstDepartureMs: NOW + 10 * HOUR_MS, expiresAt: istMidnight(TOMORROW) + 23 * HOUR_MS,
        state: { alerts: {}, sentEve: false, sentLeave: false, lastCheckedAt: null },
      });
    }
    const r = await call("POST", "/api/journeys", { legs, email: "new@example.com" });
    expect(r.status).toBe(503);
  });
});
