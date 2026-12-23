import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, until, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import {
	ROOT_CONVERSATION as conversation,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { chromium } from "playwright";
import { Browser, BrowserToolsKind } from "../contract.ts";
import { vaultReply } from "../kernel-api.ts";
import { localServer, pluginRoot } from "./plugin-root.ts";

test("sign-in changes the main agent toolset live and pins calls to its browser", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-kernel-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const chrome = await chromium.launchPersistentContext(dir, {
		channel: "chromium",
		args: ["--remote-debugging-port=0"],
		chromiumSandbox: true,
	});
	t.after(() => chrome.close());
	const [port, path] = (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split(/\r?\n/);
	const root = await pluginRoot(t);
	const server = await testServer({ ...localServer, plugins: [root, TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	const user = await owner(server, context);
	const machine = await server.host.root(
		async (ctx) =>
			ids.thing(
				await until(
					(await ctx.get(OneThing, { kind: ThisDevice.name })).thing,
					(id) => id !== "",
					within("machine", ctx),
				),
				ThisDevice,
			),
		context,
	);
	const h = await testHarness(
		server,
		{ plugins: [root], location: { machine, folder: ids.folder(server.home) } },
		context,
	);
	t.after(() => h.close(context));
	const calls: string[] = [];
	const original = fetch;
	t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
		const url = new URL(String(input));
		if (url.hostname !== "api.onkernel.com") return original(input, init);
		calls.push(`${init.method} ${url.pathname}`);
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic");
		if (init.method === "DELETE") return new Response(null, { status: 204 });
		if (url.pathname === "/browsers")
			return Response.json({ session_id: "test", cdp_ws_url: `ws://127.0.0.1:${port}${path}` });
		if (url.pathname === "/browsers/test/repl")
			return Response.json({ success: true, content: [{ type: "text", text: "hello" }] });
		if (url.pathname === "/vaults/shop/items/login")
			return Response.json({
				action: {
					name: "1password_access_approval",
					url: "onepassword://grant-brokered-access?access_request_reference=private",
					access_request_reference: "private",
				},
			});
		if (url.pathname === "/vaults/shop/items/wallet") {
			assert.deepEqual(JSON.parse(String(init.body)), { type: "wallet", spec: { provider: "link" } });
			return Response.json({ action: { name: "link_oauth", url: "https://example.org/private" } });
		}
		if (url.pathname === "/vaults/shop/items/card/operations") {
			assert.deepEqual(JSON.parse(String(init.body)), {
				type: "authorize",
				browser_id: "test",
				page_url: "https://shop.example.org",
			});
			return Response.json({ status: "pending" });
		}
		if (url.pathname === "/tasks") {
			assert.deepEqual(JSON.parse(String(init.body)).session_ids, ["test"]);
			return Response.json({ id: "goal" });
		}
		if (url.pathname === "/reports") {
			assert.equal(JSON.parse(String(init.body)).session_id, "test");
			return Response.json({ id: "report" });
		}
		throw Error("unexpected request");
	});
	await server.host.root(
		async (ctx) => {
			const browser = await ctx.get(Browser, { session: h.session });
			const signIns = await ctx.get(CredentialSignIns, { person: user.person });
			const attempt = await signIns.hold(
				{
					flow: flowOf(BrowserToolsKind),
					credential: {
						org: "org",
						projects: [],
						client: "test",
						access: "synthetic",
						refresh: "test",
						expiresAt: Date.now() / 1000 + 3600,
						scopes: ["browsers:use", "browsers:create", "browsers:delete"],
					},
				},
				ctx,
			);
			await browser.configure({ conversation, command: { action: "connect", attempt } }, ctx);
			await browser.configure(
				{
					conversation,
					command: { action: "save", config: { kind: "kernel", vaults: ["shop"], proxy: { mode: "direct" } } },
				},
				ctx,
			);
			await until(browser.mode, (m) => m === "kernel", within("remote", ctx));
		},
		context,
		{ principal: user },
	);
	const ask = async (code: string) => {
		h.respond([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("ok")]),
		]);
		assert.equal((await h.ask("use the browser", context)).status, "done");
		const result = h
			.results()
			.filter((r) => r.tool === "codemode")
			.at(-1)!;
		assert.equal(result.isError, false, `${result.text} ${calls.join(", ")}`);
		return result.text;
	};
	await ask("await tools.rolandkakonyi__browser__kernel__open({})");
	assert.match(
		await ask(`const task=await tools.rolandkakonyi__browser__kernel__create_task({description:'test'});
 const result=await tools.rolandkakonyi__browser__kernel__repl({code:'repl.write("hello")'});
 await tools.rolandkakonyi__browser__kernel__submit_report({task_id:task.id,type:'task.result',data:{result:'succeeded',evidence:'test'}});
 return result.content[0].text;`),
		/hello/,
	);
	assert.doesNotMatch(
		await ask(`const wallet=await tools.rolandkakonyi__browser__kernel__put_vault_item({vault_id:'shop',key:'wallet',type:'wallet',spec:{provider:'link'}});
 await tools.rolandkakonyi__browser__kernel__invoke_vault_operation({vault_id:'shop',key:'card',operation:{type:'authorize',browser_id:'other',page_url:'https://shop.example.org'}});
 return wallet;`),
		/private/,
	);
	await server.host.root(
		async (ctx) => {
			const browser = await ctx.get(Browser, { session: h.session });
			const key = browser.mode.value;
			const settings = await browser.configure({ conversation, command: { action: "read" } }, ctx);
			assert.deepEqual(settings?.links, [{ label: "link_oauth", url: "https://example.org/private" }]);
			const approval = await server.host.root(
				async (worker) => {
					const tools = await worker.get(Browser, { session: h.session });
					const { reply, approval } = await tools.invoke(
						{ conversation, key, name: "get_vault_item", args: { vault_id: "shop", key: "login" } },
						worker,
					);
					assert(approval);
					assert.doesNotMatch(reply, /private/);
					assert.equal(await tools.approval({ conversation, id: approval }, worker), null);
					return approval;
				},
				context,
				{ principal: { kind: "worker", session: h.session } },
			);
			assert.equal(await browser.approval({ conversation, id: approval }, ctx), "private");
			await browser.run({ conversation, key, command: { action: "pause" } }, ctx);
			await server.host.root(
				async (worker) => {
					const tools = await worker.get(Browser, { session: h.session });
					assert.equal(await tools.configure({ conversation, command: { action: "read" } }, worker), null);
					await assert.rejects(
						tools.invoke({ conversation, key, name: "repl", args: { code: "repl.write(1)" } }, worker),
					);
				},
				context,
				{ principal: { kind: "worker", session: h.session } },
			);
			await browser.configure({ conversation, command: { action: "disconnect" } }, ctx);
			const things = await ctx.get(Things, {});
			const pi = await things.pi({}, ctx);
			const project = await makeWorkspace(
				things,
				Project,
				{
					workspace: pi,
					name: "Local project",
					input: { folder: server.home },
					by: { kind: "person", person: user.person },
				},
				ctx,
			);
			const move = withTicks(await ctx.get(Workspace, { workspace: pi }), "move")!;
			await move.moveWorkspace({ workspace: h.workspace, to: project.workspace }, ctx);
			const moved = await browser.configure({ conversation, command: { action: "read" } }, ctx);
			assert.equal(moved?.config.kind, "local");
			assert.equal(browser.mode.value, "local");
		},
		context,
		{ principal: user },
	);
	assert.deepEqual(calls, [
		"POST /browsers",
		"POST /tasks",
		"POST /browsers/test/repl",
		"POST /reports",
		"PUT /vaults/shop/items/wallet",
		"POST /vaults/shop/items/card/operations",
		"GET /vaults/shop/items/login",
		"DELETE /browsers/test",
	]);
});

test("1Password approvals stay out of the browser pane and agent output, including on list and poll", () => {
	const reference = "test_approval-123";
	const action = {
		name: "1password_access_approval",
		url: `onepassword://grant-brokered-access?access_request_reference=${reference}`,
		access_request_reference: reference,
		instructions: "Poll for the decision.",
	};
	for (const value of [{ action }, [{ action }]]) {
		const result = vaultReply(value, () => assert.fail("unexpected pane link"));
		assert.equal(result.reference, reference);
		assert.doesNotMatch(result.reply, /test_approval|onepassword:|access_request_reference/);
		assert.match(result.reply, /Poll for the decision/);
	}
});
