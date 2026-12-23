import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type Credential, kernelClient, kernelFlow, register } from "../kernel-auth.ts";

function grant(n: number) {
	return {
		access_token: `access-${n}`,
		refresh_token: `refresh-${n}`,
		org_id: "test",
		expires_in: 3600,
		scope: "openid browsers:create browsers:use browsers:delete",
	};
}

test("Kernel sign-in uses Pi's return address, public registration, S256 and the API audience", async (t) => {
	const uri = "https://pi.example.org/x/pi.auth/callback";
	let sent = new URLSearchParams();
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		if (url.endsWith("/register")) {
			const body = JSON.parse(String(init.body));
			assert.deepEqual(body.redirect_uris, [uri]);
			assert.equal(body.token_endpoint_auth_method, "none");
			return Response.json({ client_id: "pi" });
		}
		const body = new URLSearchParams(String(init.body));
		assert.equal(body.get("resource"), "https://api.onkernel.com");
		assert.equal(body.get("redirect_uri"), uri);
		assert.equal(
			createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),
			sent.get("code_challenge"),
		);
		return Response.json(grant(1));
	});
	const flow = kernelFlow(register);
	const run = (accept: boolean) =>
		flow.run({
			signal: AbortSignal.timeout(5000),
			prompt: async () => assert.fail(),
			notify: (event) => {
				if (event.type === "auth_url") sent = new URL(event.url).searchParams;
			},
			catchRedirect: async ({ state }) => ({
				uri,
				wait: async () => `${uri}?code=ok&iss=https://auth.onkernel.com&state=${accept ? state : "wrong"}`,
			}),
		});
	await assert.rejects(run(false), /sign-in failed/);
	const credential = await run(true);
	assert.equal(credential.refresh, "refresh-1");
	assert.equal(sent.get("code_challenge_method"), "S256");
});

function expiredCredential(): Credential {
	return {
		org: "test",
		projects: [],
		scopes: [],
		client: "pi",
		access: "access-0",
		refresh: "refresh-0",
		expiresAt: 0,
	};
}

test("concurrent calls rotate once, persist before use and survive restart and a 401", async (t) => {
	let n = 0;
	let stored = expiredCredential();
	const store = {
		read: async () => stored,
		write: async (c: Credential) => {
			stored = c;
		},
	};
	let reject = false;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		if (String(url).endsWith("/token")) {
			assert.equal(new URLSearchParams(String(init.body)).get("refresh_token"), `refresh-${n}`);
			return Response.json(grant(++n));
		}
		assert.equal(new Headers(init.headers).get("authorization"), `Bearer access-${n}`);
		assert.equal(stored.refresh, `refresh-${n}`);
		if (reject) {
			reject = false;
			return Response.json({}, { status: 401 });
		}
		return Response.json({ id: "profile" });
	});
	const client = kernelClient(store);
	await Promise.all(Array.from({ length: 10 }, () => client.profiles.retrieve("profile")));
	assert.equal(n, 1);
	const restarted = kernelClient(store);
	await restarted.profiles.retrieve("profile");
	assert.equal(n, 1);
	reject = true;
	await restarted.profiles.retrieve("profile");
	assert.equal(n, 2);
	stored.expiresAt = 0;
	await kernelClient(store).profiles.retrieve("profile");
	assert.equal(n, 3);
});

test("refresh survives a DNS failure but never replays an uncertain exchange", async (t) => {
	let saved = expiredCredential();
	const store = {
		read: async () => saved,
		write: async (value: Credential) => {
			saved = value;
		},
	};
	let attempts = 0;
	t.mock.method(globalThis, "fetch", async (url: string) => {
		if (!String(url).endsWith("/token")) return Response.json({ id: "profile" });
		attempts++;
		if (attempts === 1)
			throw new TypeError("fetch failed", {
				cause: Object.assign(new Error("DNS unavailable"), { code: "EAI_AGAIN" }),
			});
		if (attempts === 2) return Response.json(grant(1));
		throw new DOMException("Response lost", "TimeoutError");
	});
	const request = () => kernelClient(store).profiles.retrieve("profile");
	await assert.rejects(request());
	await request();
	assert.equal(saved.refresh, "refresh-1");
	saved.expiresAt = 0;
	await assert.rejects(request());
	await assert.rejects(request(), /Reconnect/);
	assert.equal(attempts, 3);
});
