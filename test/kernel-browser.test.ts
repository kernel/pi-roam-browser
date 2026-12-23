import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
function api(url: string, requests: string[]) {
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
			return Response.json({ session_id: "session", cdp_ws_url: url });
		},
	});
}

test("failed CDP attachment releases the browser and profile lease", async () => {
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

test("one CDP connection shares tabs with the pane, protects the profile and closes once", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "roam-cdp-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const context = await chromium.launchPersistentContext(root, {
		channel: "chromium",
		args: ["--remote-debugging-port=0"],
		chromiumSandbox: true,
	});
	t.after(() => context.close());
	const [port, path] = (await readFile(join(root, "DevToolsActivePort"), "utf8")).split(/\r?\n/);
	const calls: string[] = [];
	const client = api(`ws://127.0.0.1:${port}${path}`, calls);
	const pool = sessions();
	t.after(() => pool.close());
	await Promise.all([pool.open("s", scope, remote, client), pool.open("s", scope, remote, client)]);
	await assert.rejects(pool.open("other", scope, remote, client), /Another chat.*Archive.*Close browser/);
	const active = pool.get("s", scope);
	const first = await active.pages.run(scope, { action: "state" });
	assert.equal(first.state?.tabs.length, 1);
	const page = await context.newPage();
	await page.setContent('<input id="test">');
	await active.pages.run(scope, { action: "fill", selector: "#test", text: "from pane" });
	assert.equal(await page.locator("#test").inputValue(), "from pane");
	await Promise.all([pool.stop("s"), pool.close()]);
	assert.deepEqual(calls, ["POST /browsers", "DELETE /browsers/session"]);
	await pool.open("other", scope, remote, client);
	await pool.shutdown();
	assert.deepEqual(calls.slice(2), ["POST /browsers", "DELETE /browsers/session"]);
});
