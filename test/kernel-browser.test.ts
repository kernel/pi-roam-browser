import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Kernel } from "@onkernel/sdk";
import { chromium } from "playwright";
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
