import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { APIError, Kernel } from "@onkernel/sdk";
import { type Browser, chromium } from "playwright";
import { KernelBrowsers, type LiveBrowsers } from "../kernel-browser.ts";

import type { Remote } from "../settings.ts";

const remote: Remote = { kind: "kernel", profile: "p", proxy: { mode: "auto" }, vaults: ["v"] };
const scope = { project: "p", conversation: "c", folder: "", agent: false };
function sessions() {
	let value: LiveBrowsers = {};
	return new KernelBrowsers({
		get value() {
			return value;
		},
		set(next) {
			value = next;
		},
	});
}
function api(url: string, requests: string[], id = "session") {
	return new Kernel({
		baseURL: "https://api.example.org",
		credentials: async () => ({ token: "test", expiresAt: null }),
		maxRetries: 0,
		fetch: async (input, init) => {
			requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
			if (init?.method === "DELETE") return new Response(null, { status: 204 });
			if (init?.method === "GET") return Response.json({ session_id: id, cdp_ws_url: url });
			assert.deepEqual(JSON.parse(String(init?.body)), {
				profile: { id: "p", save_changes: true },
				vaults: [{ id: "v" }],
				proxy: { mode: "auto" },
				challenge_handling: { enabled: true },
				timeout_seconds: 1800,
			});
			return Response.json({ session_id: id, cdp_ws_url: url });
		},
	});
}

test("failed CDP attachment releases the browser", async () => {
	const calls: string[] = [];
	const client = api("ws://127.0.0.1:1", calls);
	const pool = sessions();
	for (const name of ["first", "next"]) await assert.rejects(pool.open(name, scope, remote, client), /connectOverCDP/);
	assert.deepEqual(calls, [
		"POST /browsers",
		"DELETE /browsers/session",
		"POST /browsers",
		"DELETE /browsers/session",
	]);
});

async function endpoint(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "roam-cdp-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const context = await chromium.launchPersistentContext(root, {
		channel: "chromium",
		args: ["--remote-debugging-port=0"],
		chromiumSandbox: true,
	});
	t.after(() => context.close());
	const [port, path] = (await readFile(join(root, "DevToolsActivePort"), "utf8")).split(/\r?\n/);
	return { context, url: `ws://127.0.0.1:${port}${path}` };
}

test("chats can use the same saved profile concurrently and close independently", async (t) => {
	const [first, second] = await Promise.all([endpoint(t), endpoint(t)]);
	const calls: string[] = [];
	const client = api(first.url, calls, "first");
	const other = api(second.url, calls, "second");
	const pool = sessions();
	t.after(() => pool.close());
	await Promise.all([
		pool.open("s", scope, remote, client),
		pool.open("s", scope, remote, client),
		pool.open("other", scope, remote, other),
	]);
	const active = pool.get("s", scope);
	const page = await first.context.newPage();
	await page.setContent('<input id="test">');
	await active.pages.run(scope, { action: "fill", selector: "#test", text: "from pane" });
	assert.equal(await page.locator("#test").inputValue(), "from pane");
	await Promise.all([pool.stop("s"), pool.stop("s")]);
	assert.deepEqual(calls, ["POST /browsers", "POST /browsers", "DELETE /browsers/first"]);
	const remaining = await pool.get("other", scope).pages.run(scope, { action: "state" });
	assert.equal(remaining.state?.tabs.length, 1);
	await pool.shutdown();
	assert.deepEqual(calls.slice(3), ["DELETE /browsers/second"]);
});

test("a CDP interruption during fill preserves the session, pause and visible page", async (t) => {
	const { context, url } = await endpoint(t);
	const page = context.pages()[0];
	await page.setContent('<title>Login</title><input id="code">');
	const calls: string[] = [];
	const client = api(url, calls);
	const pool = sessions();
	t.after(() => pool.close());
	const connect = chromium.connectOverCDP.bind(chromium);
	const connections: Browser[] = [];
	let locked = false;
	const attempts = t.mock.method(chromium, "connectOverCDP", async (address: string) => {
		assert.equal(address, url);
		if (locked) throw Error("423 browser locked");
		const browser = await connect(address);
		connections.push(browser);
		return browser;
	});
	await pool.open("s", scope, remote, client);
	const active = pool.get("s", scope);
	const { key, pages } = active;
	const fill = t.mock.fn(async () => {
		locked = true;
		await connections[0].close();
		await t.waitFor(() => assert.equal(attempts.mock.callCount(), 2));
		assert.deepEqual(calls, ["POST /browsers", "GET /browsers/session"]);
		await page.setContent('<title>Signed in</title><input id="code">');
		locked = false;
		return "filled";
	});
	const reply = await pages.run({ ...scope, agent: true }, { action: "kernel", execute: fill });
	assert.equal(reply.result, "filled");
	await pages.run(scope, { action: "pause" });
	await t.waitFor(
		async () => {
			const { state } = await pages.run(scope, { action: "state" });
			assert.equal(state?.tabs[0]?.title, "Signed in");
			assert(state?.frame);
		},
		{ timeout: 6000 },
	);
	assert.equal(pool.get("s", scope).key, key);
	assert.equal(attempts.mock.callCount(), 3);
	assert.equal(fill.mock.callCount(), 1);
	assert.equal(connections.length, 2);
	await assert.rejects(pages.run({ ...scope, agent: true }, { action: "kernel", execute: fill }), /paused/);
	await pages.run(scope, { action: "fill", selector: "#code", text: "123" });
	assert.equal(await page.locator("#code").inputValue(), "123");
	await pool.stop("s");
	assert.deepEqual(
		calls.filter((c) => !c.startsWith("GET")),
		["POST /browsers", "DELETE /browsers/session"],
	);
});

test("a confirmed missing session is forgotten without deleting or replacing the browser", async (t) => {
	const { url } = await endpoint(t);
	const calls: string[] = [];
	const client = api(url, calls);
	const pool = sessions();
	t.after(() => pool.close());
	const connect = t.mock.method(chromium, "connectOverCDP");
	t.mock.method(client.browsers, "retrieve", async () => {
		throw new APIError(404, {}, "gone", new Headers());
	});
	await pool.open("s", scope, remote, client);
	const browser = await connect.mock.calls[0].result;
	assert(browser);
	await browser.close();
	await t.waitFor(() => assert.throws(() => pool.get("s", scope), /Open the Kernel browser/));
	assert.deepEqual(calls, ["POST /browsers"]);
	assert.equal(connect.mock.callCount(), 1);
});

test("closing during a reconnect detaches a late connection and deletes once", async (t) => {
	const { url } = await endpoint(t);
	const calls: string[] = [];
	const pool = sessions();
	t.after(() => pool.close());
	const connect = chromium.connectOverCDP.bind(chromium);
	const first = await connect(url);
	const pending = Promise.withResolvers<Browser>();
	const attempts = t.mock.method(chromium, "connectOverCDP", async () => pending.promise);
	attempts.mock.mockImplementationOnce(async () => first);
	await pool.open("s", scope, remote, api(url, calls));
	await first.close();
	await t.waitFor(() => assert.equal(attempts.mock.callCount(), 2));
	await pool.stop("s");
	const late = await connect(url);
	pending.resolve(late);
	await t.waitFor(() => assert(!late.isConnected()));
	assert.deepEqual(calls, ["POST /browsers", "GET /browsers/session", "DELETE /browsers/session"]);
});
