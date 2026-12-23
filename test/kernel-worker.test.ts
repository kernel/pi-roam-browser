import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	sessionOf,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialSignIns } from "@earendil-works/pi-roam/v1/server/auth";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ROOT_CONVERSATION as conversation,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { chromium } from "playwright";
import { Browser, BrowserToolsKind } from "../contract.ts";
import { vaultReply } from "../kernel-api.ts";
import type { Remote } from "../settings.ts";
import { localServer, pluginRoot } from "./plugin-root.ts";

async function connect(browser: Reference<typeof Browser>, person: PersonId, ctx: Ctx<PiRoamPrincipal>) {
	const signIns = await ctx.get(CredentialSignIns, { person });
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
}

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
	const h = await testHarness(server, { plugins: [root] }, context);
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
		if (url.pathname.startsWith("/vaults/shop/items/login"))
			return Response.json({
				action: {
					name: "1password_access_approval",
					url: "onepassword://grant-brokered-access?access_request_reference=private",
					access_request_reference: "private",
				},
			});
		if (url.pathname === "/vaults/shop/items/wallet" || url.pathname === "/vaults/shop/items/existing") {
			assert.deepEqual(JSON.parse(String(init.body)), { type: "wallet", spec: { provider: "link" } });
			return Response.json(
				{ action: { name: "link_oauth", url: "https://example.org/private" } },
				{ status: url.pathname.endsWith("/wallet") ? 201 : 200 },
			);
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
	const open = "return await tools.rolandkakonyi__browser__kernel__open({})";
	assert.match(await ask(open), /setup_required/);
	assert.match(h.sections().get("kernel-browser") ?? "", /Do not substitute the CLI/);
	assert.deepEqual(calls, []);
	await server.host.root(
		async (ctx) => {
			const browser = await ctx.get(Browser, { session: h.session });
			await connect(browser, user.person, ctx);
			await browser.configure(
				{
					conversation,
					command: {
						action: "save",
						useAsDefault: true,
						config: { kind: "kernel", vaults: ["shop"], proxy: { mode: "direct" } },
					},
				},
				ctx,
			);
			await until(browser.mode, (m) => m === "kernel", within("remote", ctx));
		},
		context,
		{ principal: user },
	);
	assert.match(await ask(open), /opened/);
	assert.match(
		await ask(`const task=await tools.rolandkakonyi__browser__kernel__create_task({description:'test'});
 const result=await tools.rolandkakonyi__browser__kernel__repl({code:'repl.write("hello")'});
 await tools.rolandkakonyi__browser__kernel__submit_report({task_id:task.id,type:'task.result',data:{result:'succeeded',evidence:'test'}});
 return result.content[0].text;`),
		/hello/,
	);
	const handoff =
		await ask(`const wallet=await tools.rolandkakonyi__browser__kernel__put_vault_item({vault_id:'shop',key:'wallet',type:'wallet',spec:{provider:'link'}});
 await tools.rolandkakonyi__browser__kernel__invoke_vault_operation({vault_id:'shop',key:'card',operation:{type:'authorize',browser_id:'other',page_url:'https://shop.example.org'}});
 return wallet;`);
	assert.doesNotMatch(handoff, /private/);
	assert.match(handoff, /Shown to the owner in chat/);
	await server.host.root(
		async (ctx) => {
			const browser = await ctx.get(Browser, { session: h.session });
			const key = await until(browser.mode, (m) => m !== "local" && m !== "kernel", within("active", ctx));
			const settings = await browser.configure({ conversation, command: { action: "read" } }, ctx);
			assert(settings && !("links" in settings));
			const approval = await server.host.root(
				async (worker) => {
					const tools = await worker.get(Browser, { session: h.session });
					const existing = await tools.invoke(
						{
							conversation,
							key,
							name: "put_vault_item",
							args: { vault_id: "shop", key: "existing", type: "wallet", spec: { provider: "link" } },
						},
						worker,
					);
					assert.equal(existing.approval, undefined);
					assert.doesNotMatch(existing.reply, /private/);
					const login = { vault_id: "shop", key: "login" };
					const read = await tools.invoke({ conversation, key, name: "get_vault_item", args: login }, worker);
					assert.equal(read.approval, undefined);
					assert.doesNotMatch(read.reply, /private/);
					const invoke = (type: string) =>
						tools.invoke(
							{ conversation, key, name: "invoke_vault_operation", args: { ...login, operation: { type } } },
							worker,
						);
					assert.equal((await invoke("1pw_access_request_status")).approval, undefined);
					const { reply, approval } = await invoke("1pw_create_access_request");
					assert(approval);
					assert.doesNotMatch(reply, /private/);
					assert.equal(await tools.approval({ conversation, id: approval }, worker), null);
					return approval;
				},
				context,
				{ principal: { kind: "worker", session: h.session } },
			);
			assert.deepEqual(await browser.approval({ conversation, id: approval }, ctx), [
				{
					label: "Review in 1Password",
					url: "onepassword://grant-brokered-access?access_request_reference=private",
				},
			]);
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
			await person(server, { name: "Participant", in: [h.session], role: "participant" }, context);
			await until(browser.mode, (m) => m === "local", within("shared", ctx));
			await assert.rejects(browser.run({ conversation, key, command: { action: "state" } }, ctx));
			assert.equal(await browser.start({ conversation }, ctx), "setup_required");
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
			await until(browser.mode, (m) => m === "local", within("local", ctx));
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
		"PUT /vaults/shop/items/existing",
		"GET /vaults/shop/items/login",
		"POST /vaults/shop/items/login/operations",
		"POST /vaults/shop/items/login/operations",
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
		const result = vaultReply(value);
		assert.equal(result.links.length, Array.isArray(value) ? 0 : 1);
		assert.doesNotMatch(result.reply, /test_approval|onepassword:|access_request_reference/);
		assert.match(result.reply, /Poll for the decision/);
	}
});

test("vault replies redact hosted actions without promoting unrelated items", () => {
	const url = "https://example.org/private";
	const action = { name: "spend_approval", url };
	for (const value of [
		[{ action }],
		{ expanded: { payment_methods: [{ action }] } },
		{ action: { name: "card_ingest", url } },
		{ action_url: url },
	]) {
		const { links, reply } = vaultReply(value);
		assert.deepEqual(links, []);
		assert.doesNotMatch(reply, /private/);
	}
	for (const value of [
		{ action },
		{ action: { name: "collect", url } },
		{ type: "link_balance_setup", url },
		{ state: { preparation: { status: "awaiting_approval", approval_url: url } } },
		{
			type: "add_payment_method",
			payment_method: { action: { name: "card_enrollment", url, capture_token: "private" } },
		},
	]) {
		const { links, reply } = vaultReply(value);
		assert.equal(links.length, 1);
		assert.equal(links[0].url, url);
		assert.doesNotMatch(reply, /private/);
	}
});

test("personal defaults apply only to new solo sessions without an override", async (t) => {
	const root = await pluginRoot(t);
	const server = await testServer({ ...localServer, plugins: [root, TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	const user = await owner(server, context);
	const h = await testHarness(server, { plugins: [root] }, context);
	t.after(() => h.close(context));
	await server.host.root(
		async (ctx) => {
			const browser = await ctx.get(Browser, { session: h.session });
			await connect(browser, user.person, ctx);

			const things = await ctx.get(Things, {});
			const pi = await things.pi({}, ctx);
			const by = { kind: "person", person: user.person } as const;
			const project = await makeWorkspace(
				things,
				Project,
				{ workspace: pi, name: "Project", input: { folder: server.home }, by },
				ctx,
			);
			async function chat(workspace = pi) {
				const made = await makeWorkspace(
					things,
					SessionWorkspace,
					{ workspace, name: "Chat", input: { shared: false }, by },
					ctx,
				);
				const session = sessionOf(made.workspace);
				const ref = await ctx.get(Browser, { session });
				return { session, ref, read: () => ref.configure({ conversation, command: { action: "read" } }, ctx) };
			}
			const existing = await chat();
			assert.equal((await existing.read())?.useAsDefault, false);
			const custom = await chat(project.workspace);
			await custom.ref.configure({ conversation, command: { action: "save", config: { kind: "local" } } }, ctx);
			const config: Remote = {
				kind: "kernel",
				profile: "demo",
				proxy: { id: "proxy" },
				vaults: ["first", "second"],
			};
			const save = (useAsDefault: boolean) =>
				browser.configure(
					{
						conversation,
						command: { action: "save", config, useAsDefault },
					},
					ctx,
				);
			assert.equal((await save(true))?.useAsDefault, true);
			assert.deepEqual((await existing.read())?.config, { kind: "local" });
			assert.deepEqual((await (await chat(project.workspace)).read())?.config, { kind: "local" });
			const inactive = await chat();
			const edited = { ...config, profile: "new-profile", vaults: ["third"] };
			await browser.configure(
				{ conversation, command: { action: "save", config: edited, useAsDefault: true } },
				ctx,
			);
			assert.deepEqual((await inactive.read())?.config, config);
			assert.equal((await inactive.read())?.useAsDefault, false);
			const later = await chat();
			assert.deepEqual((await later.read())?.config, edited);
			await save(true);
			assert.deepEqual((await later.read())?.config, edited);
			const solo = await chat();
			assert.deepEqual((await solo.read())?.config, config);
			assert.equal((await solo.read())?.useAsDefault, true);
			await until(solo.ref.mode, (m) => m === "kernel", within("inherits", ctx));
			await person(server, { name: "Reader", in: [solo.session], role: "viewer" }, context);
			await until(solo.ref.mode, (m) => m === "local", within("sharing", ctx));
			assert.deepEqual((await solo.read())?.config, { kind: "local" });
			assert.equal((await solo.read())?.useAsDefault, undefined);
			assert.equal(await solo.ref.start({ conversation }, ctx), "setup_required");
			await assert.rejects(
				solo.ref.configure(
					{ conversation, command: { action: "save", config: { ...config, vaults: [] }, useAsDefault: true } },
					ctx,
				),
			);
			const shared = await solo.ref.configure(
				{
					conversation,
					command: { action: "save", config: { kind: "kernel", vaults: [], proxy: { mode: "direct" } } },
				},
				ctx,
			);
			assert.deepEqual(shared?.config, { kind: "kernel", vaults: [], proxy: { mode: "direct" } });
			assert.deepEqual((await (await chat()).read())?.config, config);
			await save(false);
			const optedOut = await chat();
			assert.deepEqual((await optedOut.read())?.config, { kind: "local" });
			assert.deepEqual((await inactive.read())?.config, config);
			await save(true);
			assert.deepEqual((await optedOut.read())?.config, { kind: "local" });
			await browser.configure({ conversation, command: { action: "disconnect" } }, ctx);
			assert.deepEqual((await inactive.read())?.config, { kind: "local" });
			assert.deepEqual((await (await chat()).read())?.config, { kind: "local" });
		},
		context,
		{ principal: user },
	);
});
