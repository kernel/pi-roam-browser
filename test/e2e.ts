import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { CodingApp, Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	targetPath,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { type Browser, chromium, type Page } from "playwright";
import { approvalPath } from "../contract.ts";
import { localServer, pluginRoot } from "./plugin-root.ts";

// Only the model is scripted. Its calls go through code mode, the session worker and the plugin's server facet.
async function session(server: TestServer, url: string, script?: string[]) {
	const user = await owner(server, context);
	const by = { kind: "person", person: user.person } as const;
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const evaluate = callAnswer("codemode", {
		code: `return await tools.rolandkakonyi__browser__tools__evaluate({script:"fetch('/probe').then(r => r.ok)"})`,
	});
	const provider = await testModelProvider(
		server,
		{
			workspace: pi,
			by: user,
			script: script ?? [
				callAnswer("codemode", {
					code: `return await tools.rolandkakonyi__browser__tools__navigate({url:${JSON.stringify(url)}})`,
				}),
				"Navigation complete",
				evaluate,
				"First attempt complete",
				evaluate,
				"Second attempt complete",
				"Feedback received",
			],
		},
		context,
	);
	return server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const { workspace: project } = await makeWorkspace(
			things,
			Project,
			{ workspace: pi, name: "Test project", input: { folder: server.home, private: true }, by },
			ctx,
		);
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: project,
				name: "Test session",
				input: { shared: false, model: { provider, model: ids.model("faux-1"), thinking: "off" } },
				by,
			},
			ctx,
		);
		const { token } = await (await ctx.get(SignIns, {})).issue(
			{
				person: user.person,
				name: user.name,
				provider: "test",
				subject: user.person,
				label: "browser test",
				kind: "browser",
			},
			ctx,
		);
		return {
			token,
			path: targetPath([pi, project, workspace], { kind: "workspace", workspace }, { kind: "app", app: CodingApp }),
		};
	}, context);
}

async function ask(page: Page, message: string, reply: string) {
	await page.getByRole("textbox", { name: "Message", exact: true }).fill(message);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await page.getByText(reply, { exact: true }).waitFor();
}

async function waitForFit(page: Page) {
	await page.waitForFunction(() => {
		const image = document.querySelector<HTMLImageElement>('img[alt="Browser page"]');
		const stage = image?.parentElement?.parentElement?.parentElement;
		return (
			stage &&
			image &&
			stage.clientWidth > 0 &&
			image.naturalWidth === stage.clientWidth &&
			image.naturalHeight === stage.clientHeight
		);
	});
}

it("opens an agent-controlled browser beside chat, shares it, pauses Pi and stages page feedback", async (t) => {
	let probes = 0;
	const site = createServer((request, response) => {
		if (request.url === "/probe") {
			probes++;
			response.end("ok");
			return;
		}
		response.setHeader("Content-Type", "text/html");
		response.end(
			`<!doctype html><title>Fixture</title><a id="hero" style="position:fixed;inset:0;background:#0ae" href="/review">Review this</a>`,
		);
	});
	site.listen(0, "127.0.0.1");
	await once(site, "listening");
	t.after(() => site[Symbol.asyncDispose]());
	const address = site.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const server = await testServer(
		{ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER], idleMs: 60_000 },
		context,
	);
	try {
		const origin = `http://127.0.0.1:${server.port}`;
		await using browser = await chromium.launch({ channel: "chromium" });
		const { token, path } = await session(server, url);
		const page = await browser.newPage({
			viewport: { width: 1600, height: 1000 },
			storageState: {
				cookies: [],
				origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }],
			},
		});
		page.setDefaultTimeout(15_000);
		await page.goto(origin + path);

		await ask(page, "Open the fixture", "Navigation complete");
		await page.getByRole("tab", { name: "Browser" }).waitFor();
		const screen = page.getByRole("application", { name: "Interactive browser" });
		await waitForFit(page);
		const before = await screen.boundingBox();
		await page.setViewportSize({ width: 1330, height: 800 });
		await waitForFit(page);
		const after = await screen.boundingBox();
		assert.notEqual(before?.height, after?.height);
		await screen.click();
		await page.locator(`input[aria-label="Address"][value="${url}/review"]`).waitFor();

		// Run the same script before and after Resume; the fixture records the real side effect.
		const resume = page.getByRole("button", { name: "Resume" });
		assert.equal(await resume.count(), 0);
		await page.getByRole("button", { name: "Pause Pi" }).click();
		await resume.waitFor();
		await ask(page, "Evaluate while paused", "First attempt complete");
		assert.equal(probes, 0);
		await resume.click();
		await resume.waitFor({ state: "hidden" });
		await ask(page, "Evaluate after resume", "Second attempt complete");
		assert.equal(probes, 1);

		await page.getByRole("button", { name: "Developer tools" }).click();
		await page.getByRole("button", { name: "Network", exact: true }).click();
		await page
			.locator("pre")
			.filter({ hasText: `${url}/probe` })
			.waitFor();
		await page.getByRole("button", { name: "Developer tools" }).click();
		const responsive = page.getByRole("button", { name: "Responsive mode" });
		await responsive.click();
		await page.getByRole("button", { name: "Mobile", exact: true }).click();
		await page.getByText("390 × 844", { exact: true }).waitFor();
		await responsive.click();
		await page.waitForFunction(
			() => document.querySelector<HTMLImageElement>('img[alt="Browser page"]')?.naturalWidth === 390,
		);
		await page.getByRole("button", { name: "Annotate" }).click();
		await screen.click();
		const comment = "Improve the hero contrast";
		await page.getByRole("textbox", { name: "Comment", exact: true }).fill(comment);
		await page.getByRole("button", { name: "Save comment" }).click();
		const transcript = page.getByRole("region", { name: "Conversation" });
		assert.equal(await transcript.getByText(comment).count(), 0);
		await page.getByRole("button", { name: "Send to Pi" }).click();
		await transcript.getByText("Feedback received", { exact: true }).waitFor();
		const sent = transcript.getByRole("article", { name: "You" }).filter({ hasText: comment });
		assert.match(await sent.innerText(), /#hero/);
		assert.match(await sent.innerText(), /"width":390,"height":844/);
		await sent.getByRole("button", { name: /browser-1\.jpg/ }).waitFor();
		await responsive.click();
		await page.getByRole("button", { name: "Fit pane" }).click();
		await responsive.click();
		await waitForFit(page);
		assert.deepEqual(server.errors, []);
		assert.deepEqual(server.pageErrors, []);
	} finally {
		await server.close(context);
	}
});

it("on a phone, a swipe scrolls the page, a tap clicks and a pinch zooms, without selecting text", async (t) => {
	const reports: { y: number; selected: string; clicks: number }[] = [];
	const site = createServer((request, response) => {
		const { searchParams, pathname } = new URL(request.url!, "http://site");
		if (pathname === "/report") {
			reports.push(JSON.parse(searchParams.get("state")!));
			response.end();
			return;
		}
		response.setHeader("Content-Type", "text/html");
		response.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Fixture</title>
<body style="margin:0;font:20px sans-serif">${"<p>Some text to read on a long page.</p>".repeat(200)}
<script>
let clicks = 0;
const report = () => fetch("/report?state=" + encodeURIComponent(JSON.stringify({ y: scrollY, selected: String(getSelection()), clicks })));
addEventListener("scroll", report);
addEventListener("click", () => { clicks++; report(); });
document.addEventListener("selectionchange", report);
</script>`);
	});
	site.listen(0, "127.0.0.1");
	await once(site, "listening");
	t.after(() => site[Symbol.asyncDispose]());
	const address = site.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const server = await testServer(
		{ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER], idleMs: 60_000 },
		context,
	);
	try {
		const origin = `http://127.0.0.1:${server.port}`;
		await using browser = await chromium.launch({ channel: "chromium" });
		const { token, path } = await session(server, url);
		const page = await browser.newPage({
			viewport: { width: 412, height: 915 },
			hasTouch: true,
			isMobile: true,
			deviceScaleFactor: 2,
			storageState: {
				cookies: [],
				origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }],
			},
		});
		page.setDefaultTimeout(15_000);
		await page.goto(origin + path);
		await ask(page, "Open the fixture", "Navigation complete");
		await page.getByRole("tab", { name: "Browser" }).tap();
		const screen = page.getByRole("application", { name: "Interactive browser" });
		await waitForFit(page);
		const box = (await screen.boundingBox())!;
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		const touches = await page.context().newCDPSession(page);
		const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: [number, number][]) =>
			touches.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: points.map(([x, y], id) => ({ x, y, id })),
			});
		const until = async (what: string, done: () => boolean | Promise<boolean>) => {
			for (let tries = 0; !(await done()); tries++) {
				assert.ok(tries < 100, `${what}: ${JSON.stringify(reports.at(-1))}`);
				await page.waitForTimeout(50);
			}
		};

		await touch("touchStart", [x, y + 150]);
		for (let moved = 15; moved <= 300; moved += 15) {
			await touch("touchMove", [x, y + 150 - moved]);
			await page.waitForTimeout(8);
		}
		await touch("touchEnd");
		await until("scrolled", () => (reports.at(-1)?.y ?? 0) > 250);
		assert.ok(reports.every(({ selected, clicks }) => selected === "" && clicks === 0));

		await page.waitForTimeout(1500);
		await touch("touchStart", [x, y]);
		await touch("touchEnd");
		await until("clicked", () => reports.at(-1)?.clicks === 1);

		const width = async () => (await screen.boundingBox())!.width;
		const scrolled = reports.at(-1)!.y;
		await touch("touchStart", [x - 40, y], [x + 40, y]);
		for (let spread = 50; spread <= 120; spread += 10) await touch("touchMove", [x - spread, y], [x + spread, y]);
		await touch("touchEnd");
		await until("zoomed", async () => (await width()) > box.width * 2.5);
		assert.equal(reports.at(-1)!.y, scrolled);
		// Magnified, a finger looks around this page before it scrolls the remote one.
		await touch("touchStart", [x, y]);
		await touch("touchMove", [x + 30, y]);
		await touch("touchMove", [x + 60, y + 40]);
		await page.waitForTimeout(100);
		await touch("touchEnd");
		await page.waitForTimeout(300);
		assert.equal(reports.at(-1)!.y, scrolled);
		if (process.env.E2E_SCREENSHOT) await page.screenshot({ path: process.env.E2E_SCREENSHOT });
		assert.deepEqual(server.errors, []);
		assert.deepEqual(server.pageErrors, []);
	} finally {
		await server.close(context);
	}
});

it("a first-message Kernel request opens setup instead of launching a local browser", async (t) => {
	const server = await testServer({ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	const origin = `http://127.0.0.1:${server.port}`;
	const { token, path } = await session(server, "about:blank", [
		callAnswer("codemode", { code: `return await tools.rolandkakonyi__browser__kernel__open({})` }),
		"Choose your vaults in Browser settings.",
	]);
	await using browser = await chromium.launch({ channel: "chromium" });
	const page = await browser.newPage({
		viewport: { width: 1500, height: 900 },
		storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }] },
	});
	page.setDefaultTimeout(6000);
	await page.goto(origin + path);
	await ask(page, "Open a Kernel browser", "Choose your vaults in Browser settings.");
	await page.getByRole("button", { name: "Connect Kernel", exact: true }).waitFor();
	assert.equal(await page.getByRole("application", { name: "Interactive browser" }).count(), 0);
	assert.deepEqual(server.errors, []);
	assert.deepEqual(server.pageErrors, []);
});

const request = (type: string, key = "login") =>
	callAnswer("codemode", {
		code: `return await tools.rolandkakonyi__browser__kernel__invoke_vault_operation({vault_id:"test-id",key:"${key}",operation:{type:"${type}"}})`,
	});

async function kernelPage(
	t: TestContext,
	script: string[] = [],
	vault?: (path: string) => Response | undefined | Promise<Response | undefined>,
) {
	const server = await testServer({ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	const origin = `http://127.0.0.1:${server.port}`;
	const { token, path } = await session(server, "about:blank", [
		callAnswer("codemode", { code: `return await tools.rolandkakonyi__browser__kernel__open({})` }),
		"Select a vault to continue.",
		...script,
	]);
	const profile = join(server.home, "cdp");
	const chrome = await chromium.launchPersistentContext(profile, {
		channel: "chromium",
		args: ["--remote-debugging-port=0"],
		chromiumSandbox: true,
	});
	t.after(() => chrome.close());
	const [port, endpoint] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/);
	const browser = await chromium.launch({ channel: "chromium" });
	t.after(() => browser.close());
	const page = await browser.newPage({
		viewport: { width: 1500, height: 900 },
		storageState: { cookies: [], origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }] },
	});
	page.setDefaultTimeout(10000);
	const original = fetch;
	const grants: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
		const url = new URL(String(input));
		if (url.hostname === "auth.onkernel.com") {
			if (url.pathname === "/register") return Response.json({ client_id: "testing" });
			const grant = new URLSearchParams(String(init.body)).get("grant_type")!;
			grants.push(grant);
			return Response.json({
				access_token: `test-${grants.length}`,
				refresh_token: `rotate-${grants.length}`,
				expires_in: grants.length === 1 ? 1 : 3600,
				scope: "openid browsers:create browsers:use browsers:delete profiles:read vaults:read proxies:read",
				org_id: "test-org",
			});
		}
		if (url.hostname === "api.onkernel.com") {
			assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-2");
			if (init.method === "DELETE") return new Response(null, { status: 204 });
			if (url.pathname === "/browsers" || url.pathname === "/browsers/test")
				return Response.json({ session_id: "test", cdp_ws_url: `ws://127.0.0.1:${port}${endpoint}` });
			const response = await vault?.(url.pathname);
			if (response) return response;
			return Response.json([{ id: "test-id", name: `Test ${url.pathname.slice(1)}` }]);
		}
		return original(input, init);
	});
	await page.context().route("https://auth.onkernel.com/**", async (route) => {
		const params = new URL(route.request().url()).searchParams;
		const callback = new URL(params.get("redirect_uri")!);
		assert.equal(callback.origin, origin);
		callback.search = new URLSearchParams({
			code: "ok",
			state: params.get("state")!,
			iss: "https://auth.onkernel.com",
		}).toString();
		await route.fulfill({ status: 302, headers: { location: callback.href } });
	});
	await page.goto(origin + path);
	t.mock.method(chromium, "executablePath", () => `${server.home}/missing-chromium`);
	t.after(() => {
		assert.deepEqual(server.errors, []);
		assert.deepEqual(server.pageErrors, []);
	});
	return { page, chrome, grants, origin };
}

async function openKernel(page: Page) {
	await ask(page, "Open a Kernel browser with my vault", "Select a vault to continue.");
	const connect = page.getByRole("button", { name: "Connect Kernel", exact: true });
	await connect.or(page.getByRole("checkbox", { name: "Test vaults" })).waitFor();
	if (await connect.isVisible()) await connect.click();
	await page.getByRole("checkbox", { name: "Test vaults" }).check();
	await page.getByLabel("Profile", { exact: true }).selectOption("test-id");
	await page.getByRole("checkbox", { name: "Use as default for new sessions" }).check();
	await page.getByRole("button", { name: "Save and open" }).click();
	await page.getByRole("button", { name: "Close browser", exact: true }).waitFor();
}

it("connects without local Chromium and refreshes the credential on launch", async (t) => {
	const { page, grants } = await kernelPage(t);
	await page
		.getByRole("button", { name: /Add a view/ })
		.first()
		.click();
	await page.getByRole("menuitem", { name: "Browser" }).click();
	await page.getByRole("button", { name: "Install Chromium" }).waitFor();
	await page.getByRole("button", { name: "Connect your KERNEL account ☁️" }).click();
	await page.getByRole("checkbox", { name: "Test vaults" }).waitFor();
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await page.getByRole("button", { name: "Use KERNEL ☁️" }).waitFor();
	await page.getByRole("button", { name: "Close Browser", exact: true }).click();
	await openKernel(page);
	await page.getByRole("button", { name: "Close browser", exact: true }).click();
	await page.getByRole("button", { name: "Open Kernel browser" }).waitFor();
	assert.deepEqual(grants, ["authorization_code", "refresh_token"]);
});

it("forwards typing, text insertion and paste without editing the chat", async (t) => {
	const { page, chrome, origin } = await kernelPage(t);
	await openKernel(page);
	const target = chrome.pages()[0];
	await target.setContent('<input aria-label="Code" style="position:fixed;inset:0;width:100%;height:100%">');
	await waitForFit(page);
	const message = page.getByRole("textbox", { name: "Message", exact: true });
	await message.focus();
	await page.getByRole("application", { name: "Interactive browser" }).click();
	await page.keyboard.type("13");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.insertText("2");
	await target.waitForFunction(() => document.querySelector("input")?.value === "123");
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
	await page.evaluate(() => navigator.clipboard.writeText("654321"));
	await page.keyboard.press("Meta+a");
	await page.keyboard.press("Control+v");
	await target.waitForFunction(() => document.querySelector("input")?.value === "654321");
	assert.equal(await page.getByLabel("Browser keyboard").inputValue(), "");
	assert.equal((await message.innerText()).trim(), "");
	await page.keyboard.press("Escape");
	assert.equal(await page.getByLabel("Browser keyboard").evaluate((el) => el.matches(":focus")), false);
});

it("shows only new payment requests in chat, even when the first call polls an old spend", async (t) => {
	const old = {
		id: "old-card",
		key: "old",
		state: { status: "pending_authorization" },
		action: { name: "spend_approval", url: "https://example.org/old" },
	};
	const card = {
		id: "new-card",
		state: { status: "pending_authorization" },
		action: { name: "spend_approval", url: "https://example.org/new" },
	};
	let authorized = false;
	const { page } = await kernelPage(
		t,
		[
			request("authorize", "old"),
			callAnswer("codemode", {
				code: `return await tools.rolandkakonyi__browser__kernel__list_vault_items({vault_id:"test-id"})`,
			}),
			"Vault listed.",
			request("authorize", "card"),
			request("authorize", "card"),
			"Review the payment in chat.",
		],
		(path) => {
			if (path === "/vaults/test-id/items") return Response.json([old]);
			if (path === "/vaults/test-id/items/old" || path === "/vaults/test-id/items/old/operations")
				return Response.json(old);
			if (path === "/vaults/test-id/items/card")
				return Response.json(authorized ? card : { state: { status: "requested" } });
			if (path === "/vaults/test-id/items/card/operations") {
				authorized = true;
				return Response.json(card);
			}
		},
	);
	await openKernel(page);
	await ask(page, "List the vault", "Vault listed.");
	assert.equal(await page.locator('a[href="https://example.org/old"]').count(), 0);
	await ask(page, "Authorize", "Review the payment in chat.");
	const payment = page.getByRole("region", { name: "Conversation" }).getByRole("link", { name: /Review payment/ });
	await payment.waitFor();
	assert.equal(await payment.getAttribute("href"), "https://example.org/new");
	assert.equal(await page.locator('a[href="https://example.org/new"]').count(), 1);
});

it("hands off 1Password access once and dismisses the card after approval", async (t) => {
	const reference = "test_only-123";
	const native = `onepassword://grant-brokered-access?access_request_reference=${reference}`;
	let approved = false;

	const { page, origin } = await kernelPage(
		t,
		[
			request("1pw_create_access_request"),
			request("1pw_access_request_status"),
			"Please review the 1Password request in chat.",
			request("1pw_access_request_status"),
			"Request complete.",
		],
		(path) => {
			if (path === "/vaults/test-id/items/login/operations")
				return Response.json(
					approved
						? { type: "credential", state: { status: "ready" } }
						: {
								type: "credential",
								action: {
									name: "1password_access_approval",
									url: native,
									access_request_reference: reference,
									instructions: "Request approval.",
								},
							},
				);
		},
	);
	await openKernel(page);
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
	await ask(page, "Request access", "Please review the 1Password request in chat.");

	const card = page.getByRole("region", { name: "Conversation" }).getByRole("link", { name: /Review in 1Password/ });
	await card.waitFor();
	assert.equal(await card.count(), 1);
	await page.getByRole("button", { name: "Copy 1Password link" }).click();
	assert.equal(await page.evaluate(() => navigator.clipboard.readText()), native);
	assert.equal(await page.locator('a[href^="onepassword:"]').count(), 0);
	const [handoff] = await Promise.all([page.context().waitForEvent("page"), card.click()]);
	const link = handoff.getByRole("link", { name: "Open 1Password" });
	await link.waitFor();
	assert.equal(await link.getAttribute("href"), native);
	assert(!handoff.url().includes(reference));
	await handoff.goto(`${origin}${approvalPath}?invalid#bad%26return_url=foo`);
	assert.equal(await link.count(), 0);
	await handoff.close();
	approved = true;
	await ask(page, "Approved", "Request complete.");
	await card.waitFor({ state: "hidden" });
});

it("keeps the browser open through a 1Password fill and restores control without resubmitting", async (t) => {
	const connect = chromium.connectOverCDP.bind(chromium);
	const clients: Browser[] = [];
	let locked = false;
	t.mock.method(chromium, "connectOverCDP", async (url: string) => {
		if (locked) throw new Error("423 browser locked");
		const client = await connect(url);
		clients.push(client);
		return client;
	});
	const release = Promise.withResolvers<void>();
	let fills = 0;
	const { page, chrome } = await kernelPage(t, [request("1pw_fill"), "Submitted."], async (path) => {
		if (path !== "/vaults/test-id/items/login/operations") return;
		fills++;
		locked = true;
		await clients[0].close();
		await release.promise;
		return Response.json({ type: "1pw_fill", status: "fill_submitted" });
	});
	await openKernel(page);
	await waitForFit(page);
	const surface = page.getByRole("application", { name: "Interactive browser" });
	const response = ask(page, "Fill the login", "Submitted.");
	try {
		await page.getByText(/Reconnecting to the Kernel browser/).waitFor();
		assert.equal(clients.length, 1);
		await chrome.pages()[0].setContent('<input style="position:fixed;inset:0;width:100%;height:100%">');
		// CDP can recover before the tool response arrives.
		locked = false;
		await surface.waitFor({ timeout: 5000 });
	} finally {
		release.resolve();
		await response;
	}
	await surface.click();
	await page.keyboard.type("ok");
	await chrome
		.pages()[0]
		.waitForFunction(() => document.querySelector("input")?.value === "ok", undefined, { timeout: 5000 });
	assert.equal(fills, 1);
	assert.equal(clients.length, 2);
});
