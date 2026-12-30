import { describe, expect, it } from "vitest";

import { DeliveryMode, HTTPClient, plainPasswordSync } from "../src/index";
import type { UserRef } from "../src/types";

describe("HTTPClient", () => {
  it("发送 trace 可选、返回轨迹 ID，旧 postPacket 保持 void，uint64 受理 ID 完整", async () => {
    const target = { nodeId: "4096", userId: "1025" };
    const bodies: Record<string, unknown>[] = [];
    const client = new HTTPClient("http://turntf.test", { fetch: async (_url, init) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer http-only");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>; bodies.push(body);
      if (body.delivery_kind === "transient") return new Response(
        '{"packet_id":18446744073709551615,"source_node_id":4096,"target_node_id":4096,"recipient":{"node_id":4096,"user_id":1025},"delivery_mode":"best_effort","trace_id":"transient-trace"}',
        { status: 202 });
      return Response.json({ node_id: "4096", seq: "1", recipient: { node_id: "4096", user_id: "1025" },
        body: "AQ==", ...(body.trace_requested ? { trace_id: "persistent-trace" } : {}) }, { status: 201 });
    } });
    expect((await client.postMessage("http-only", target, new Uint8Array([1]))).traceId).toBeUndefined();
    expect(bodies[0]).not.toHaveProperty("trace_requested");
    expect((await client.postMessage("http-only", target, new Uint8Array([1]), { traceRequested: true })).traceId).toBe("persistent-trace");
    expect(bodies[1]?.trace_requested).toBe(true);
    expect(await client.postPacketWithResult("http-only", "4096", target, new Uint8Array([1]), DeliveryMode.BestEffort,
      { traceRequested: true })).toMatchObject({ packetId: "18446744073709551615", traceId: "transient-trace", recipient: target });
    expect(bodies[2]?.trace_requested).toBe(true);
    expect(await client.postPacket("http-only", "4096", target, new Uint8Array([1]), DeliveryMode.BestEffort)).toBeUndefined();
    expect(bodies[3]).not.toHaveProperty("trace_requested");
  });
  it("encodes metadata bodies as base64 and decodes scan responses", async () => {
    const owner: UserRef = { nodeId: "4096", userId: "1025" };
    const key = "prefs.theme";
    const expiresAt = "2026-05-01T00:00:00Z";

    const client = new HTTPClient("http://turntf.test", {
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request?.url ?? String(input));
        const method = init?.method ?? request?.method ?? "GET";
        const headers = new Headers(init?.headers ?? request?.headers);

        expect(headers.get("Authorization")).toBe("Bearer admin-token");

        if (url.pathname === "/nodes/4096/users/1025/metadata" && method === "GET") {
          expect(url.searchParams.get("prefix")).toBe("prefs.");
          expect(url.searchParams.get("after")).toBe(key);
          expect(url.searchParams.get("limit")).toBe("2");
          return Response.json({
            items: [
              {
                owner,
                key: "prefs.alpha",
                value: Buffer.from([0xff, 0x00]).toString("base64"),
                updated_at: "hlc-scan-1",
                deleted_at: "",
                expires_at: "",
                origin_node_id: "4096"
              },
              {
                owner,
                key: "prefs.beta",
                value: Buffer.from("next").toString("base64"),
                updated_at: "hlc-scan-2",
                deleted_at: "",
                expires_at: expiresAt,
                origin_node_id: "4096"
              }
            ],
            count: 2,
            next_after: "prefs.beta"
          });
        }

        if (url.pathname === `/nodes/4096/users/1025/metadata/${key}` && method === "GET") {
          return Response.json({
            owner,
            key,
            value: Buffer.from([0xaa, 0xbb]).toString("base64"),
            updated_at: "hlc-get",
            deleted_at: "",
            expires_at: expiresAt,
            origin_node_id: "4096"
          });
        }

        if (url.pathname === `/nodes/4096/users/1025/metadata/${key}` && method === "PUT") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
          expect(body.value).toBe("");
          expect(body.expires_at).toBe(expiresAt);
          return Response.json(
            {
              owner,
              key,
              value: "",
              updated_at: "hlc-upsert",
              deleted_at: "",
              expires_at: expiresAt,
              origin_node_id: "4096"
            },
            { status: 201 }
          );
        }

        if (url.pathname === `/nodes/4096/users/1025/metadata/${key}` && method === "DELETE") {
          return Response.json({
            owner,
            key,
            value: Buffer.from("gone").toString("base64"),
            updated_at: "hlc-upsert",
            deleted_at: "hlc-deleted",
            expires_at: expiresAt,
            origin_node_id: "4096"
          });
        }

        throw new Error(`unexpected request: ${method} ${url.toString()}`);
      }
    });

    const metadata = await client.getUserMetadata("admin-token", owner, key);
    expect(metadata.key).toBe(key);
    expect(Array.from(metadata.value)).toEqual([0xaa, 0xbb]);
    expect(metadata.expiresAt).toBe(expiresAt);

    const upserted = await client.upsertUserMetadata("admin-token", owner, key, {
      value: new Uint8Array(),
      expiresAt
    });
    expect(upserted.updatedAt).toBe("hlc-upsert");
    expect(upserted.value).toHaveLength(0);

    const page = await client.scanUserMetadata("admin-token", owner, {
      prefix: "prefs.",
      after: key,
      limit: 2
    });
    expect(page.count).toBe(2);
    expect(page.nextAfter).toBe("prefs.beta");
    expect(Array.from(page.items[0]!.value)).toEqual([0xff, 0x00]);

    const deleted = await client.deleteUserMetadata("admin-token", owner, key);
    expect(deleted.deletedAt).toBe("hlc-deleted");
    expect(Array.from(deleted.value)).toEqual(Array.from(Buffer.from("gone")));
  });

  it("supports login_name login and maps login_name fields", async () => {
    const client = new HTTPClient("http://turntf.test", {
      fetch: async (input, init) => {
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request?.url ?? String(input));
        const method = init?.method ?? request?.method ?? "GET";
        const headers = new Headers(init?.headers ?? request?.headers);

        if (url.pathname === "/auth/login" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
          expect(body.login_name).toBe("alice.login");
          expect("node_id" in body).toBe(false);
          expect("user_id" in body).toBe(false);
          return Response.json({
            token: "alice-token",
            user: {
              node_id: "4096",
              user_id: "1025",
              username: "alice",
              login_name: "alice.login"
            }
          });
        }

        expect(headers.get("Authorization")).toBe("Bearer admin-token");

        if (url.pathname === "/users" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
          expect(body.username).toBe("alice");
          expect(body.login_name).toBe("alice.login");
          expect(typeof body.password).toBe("string");
          return Response.json(
            {
              node_id: "4096",
              user_id: "1025",
              username: "alice",
              login_name: "alice.login",
              role: "user",
              profile: {},
              system_reserved: false,
              created_at: "2026-05-01T00:00:00Z",
              updated_at: "2026-05-01T00:00:00Z",
              origin_node_id: "4096"
            },
            { status: 201 }
          );
        }

        if (url.pathname === "/cluster/nodes/4096/logged-in-users" && method === "GET") {
          return Response.json({
            target_node_id: "4096",
            items: [
              { node_id: "4096", user_id: "1025", username: "alice", login_name: "alice.login" }
            ],
            count: 1
          });
        }

        throw new Error(`unexpected request: ${method} ${url.toString()}`);
      }
    });

    const token = await client.loginWithPassword(
      " alice.login ",
      plainPasswordSync("alice-password")
    );
    expect(token).toBe("alice-token");

    const created = await client.createUser("admin-token", {
      username: "alice",
      loginName: " alice.login ",
      password: plainPasswordSync("alice-password"),
      role: "user"
    });
    expect(created.loginName).toBe("alice.login");

    const users = await client.listNodeLoggedInUsers("admin-token", "4096");
    expect(users[0]?.loginName).toBe("alice.login");
  });

  it("supports communicable user list filters and hidden login names", async () => {
    let requests = 0;
    const client = new HTTPClient("http://turntf.test", {
      fetch: async (input, init) => {
        requests += 1;
        const request = input instanceof Request ? input : undefined;
        const url = new URL(request?.url ?? String(input));
        const method = init?.method ?? request?.method ?? "GET";
        const headers = new Headers(init?.headers ?? request?.headers);

        expect(headers.get("Authorization")).toBe("Bearer user-token");
        expect(method).toBe("GET");
        expect(url.pathname).toBe("/users");

        if (requests === 1) {
          expect(url.searchParams.get("name")).toBe("Bob");
          expect(url.searchParams.get("uid")).toBe("4096:1026");
          return Response.json([
            {
              node_id: "4096",
              user_id: "1026",
              username: "bob",
              login_name: "",
              role: "user",
              profile: { display_name: "Bobby" },
              system_reserved: false,
              created_at: "2026-05-01T00:00:00Z",
              updated_at: "2026-05-01T00:00:00Z",
              origin_node_id: "4096"
            }
          ]);
        }

        expect(url.searchParams.has("name")).toBe(false);
        expect(url.searchParams.has("uid")).toBe(false);
        return Response.json({
          items: [
            {
              node_id: "4096",
              user_id: "1025",
              username: "alice",
              login_name: "alice.login",
              role: "user",
              profile: {},
              system_reserved: false,
              created_at: "2026-05-01T00:00:00Z",
              updated_at: "2026-05-01T00:00:00Z",
              origin_node_id: "4096"
            },
            {
              node_id: "4096",
              user_id: "1026",
              username: "bob",
              login_name: "",
              role: "user",
              profile: {},
              system_reserved: false,
              created_at: "2026-05-01T00:00:00Z",
              updated_at: "2026-05-01T00:00:00Z",
              origin_node_id: "4096"
            }
          ],
          count: 2
        });
      }
    });

    const filtered = await client.listUsers("user-token", {
      name: " Bob ",
      uid: { nodeId: "4096", userId: "1026" }
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.username).toBe("bob");
    expect(filtered[0]?.loginName).toBe("");

    const all = await client.listUsers("user-token", {
      uid: { nodeId: "0", userId: "0" }
    });
    expect(all).toHaveLength(2);
    expect(all[1]?.loginName).toBe("");

    await expect(client.listUsers("user-token", {
      uid: { nodeId: "0", userId: "1026" }
    })).rejects.toThrow("request.uid must provide both nodeId and userId together");
    expect(requests).toBe(2);
  });
});
