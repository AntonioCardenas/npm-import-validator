import { describe, it } from "mocha";
import * as assert from "assert";
import { FetchLike, OsvClient, parseOsvResponse } from "../osvClient";

function fakeFetch(
  handler: (body: { package: { name: string; ecosystem: string }; version?: string }) => unknown,
  calls: unknown[] = []
): FetchLike {
  return async (_url, init) => {
    const body = JSON.parse(init?.body ?? "{}");
    calls.push(body);
    const payload = handler(body);
    if (payload instanceof Error) {
      throw payload;
    }
    return { ok: true, status: 200, json: async () => payload };
  };
}

describe("osvClient", () => {
  it("parses advisories, flags MAL-* ids and aliases, and sorts malware first", () => {
    const advisories = parseOsvResponse({
      vulns: [
        { id: "GHSA-aaaa-bbbb-cccc", summary: "Prototype pollution" },
        { id: "MAL-2025-42", details: "Steals   tokens\nfrom env" },
        { id: "GHSA-dddd-eeee-ffff", summary: "x", aliases: ["MAL-2024-7"] },
        { id: "GHSA-aaaa-bbbb-cccc", summary: "duplicate" },
      ],
    });
    assert.deepStrictEqual(
      advisories.map((a) => [a.id, a.isMalware]),
      [
        ["MAL-2025-42", true],
        ["GHSA-dddd-eeee-ffff", true],
        ["GHSA-aaaa-bbbb-cccc", false],
      ]
    );
    assert.strictEqual(advisories[0].summary, "Steals tokens from env");
  });

  it("recognises GitHub malware advisories by CWE-506 or summary", () => {
    const advisories = parseOsvResponse({
      vulns: [
        { id: "GHSA-c2m4-w5hm-vqjw", summary: "crossenv is malware" },
        {
          id: "GHSA-mh6f-8j2x-4483",
          summary: "Critical severity vulnerability that affects event-stream",
          database_specific: { cwe_ids: ["CWE-506"] },
        },
        { id: "GHSA-r5fr-rjxr-66jc", summary: "lodash vulnerable to Code Injection" },
      ],
    });
    assert.deepStrictEqual(
      advisories.map((a) => [a.id, a.isMalware]),
      [
        ["GHSA-c2m4-w5hm-vqjw", true],
        ["GHSA-mh6f-8j2x-4483", true],
        ["GHSA-r5fr-rjxr-66jc", false],
      ]
    );
  });

  it("returns [] for empty or malformed responses", () => {
    assert.deepStrictEqual(parseOsvResponse({}), []);
    assert.deepStrictEqual(parseOsvResponse(null), []);
    assert.deepStrictEqual(parseOsvResponse({ vulns: "nope" }), []);
  });

  it("queries by version so long-fixed vulnerabilities are not reported", async () => {
    const calls: Array<{ version?: string }> = [];
    const client = new OsvClient({
      fetchImpl: fakeFetch(() => ({ vulns: [] }), calls),
    });
    await client.queryPackage("lodash", "4.17.21");
    await client.queryPackage("left-pad", "latest");
    assert.strictEqual(calls[0].version, "4.17.21");
    assert.strictEqual(calls[1].version, undefined, "non-semver versions are dropped");
  });

  it("caches results and de-duplicates concurrent queries", async () => {
    const calls: unknown[] = [];
    const client = new OsvClient({
      fetchImpl: fakeFetch(() => ({ vulns: [{ id: "MAL-1" }] }), calls),
    });
    const [a, b] = await Promise.all([client.queryPackage("evil"), client.queryPackage("evil")]);
    const c = await client.queryPackage("evil");
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(a, b);
    assert.deepStrictEqual(a, c);
    assert.strictEqual(a[0].isMalware, true);
  });

  it("never throws and does not cache failures", async () => {
    let fail = true;
    const calls: unknown[] = [];
    const client = new OsvClient({
      fetchImpl: fakeFetch(() => (fail ? new Error("offline") : { vulns: [{ id: "GHSA-1" }] }), calls),
    });
    assert.deepStrictEqual(await client.queryPackage("pkg"), []);
    fail = false;
    const retry = await client.queryPackage("pkg");
    assert.strictEqual(retry.length, 1);
    assert.strictEqual(calls.length, 2);
  });

  it("times out slow responses", async () => {
    const client = new OsvClient({
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    assert.deepStrictEqual(await client.queryPackage("slow"), []);
  });
});
