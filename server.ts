import { join } from "node:path";
import {
	allow,
	contribute,
	defineFacet,
	deny,
	invalid,
	isChordError,
	NO_THING,
	RolePlaces,
	ShareList,
	Workspace,
	type Writable,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
	callerKey,
	callerOfPrincipal,
	givesTo,
	Http,
	OneThing,
	ServerRuntime,
	SessionAccess,
	Things,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows } from "@earendil-works/pi-roam/v1/server/auth";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { APIError } from "@onkernel/sdk";
import { chromium } from "playwright";
import { browserScope, soleOwner } from "./access.ts";
import { account, Preferences, selection } from "./account.ts";
import { approvalPage } from "./approval-page.ts";
import { approvalPath, BROWSER_SWITCHES, Browser, BrowserToolsKind, KernelToolsKind } from "./contract.ts";
import { BrowserEngine, localBrowser } from "./engine.ts";
import { Installer } from "./installer.ts";
import { checkedCall, execute, observeSpends, vaultReply } from "./kernel-api.ts";
import { kernelFlow } from "./kernel-auth.ts";
import { KernelBrowsers, type LiveBrowsers } from "./kernel-browser.ts";
import { KERNEL_SWITCHES } from "./kernel-tools.ts";
import { messages } from "./messages.ts";
import { browserPlugin } from "./plugin.ts";
import type { Reply } from "./protocol.ts";

const handoffs = new Set([
	"authorize",
	"restart_verification",
	"prepare_checkout",
	"collect",
	"1pw_create_access_request",
	"1pw_recover",
	"add_payment_method",
	"link_balance_setup",
]);

const switches = browserPlugin.thingValue(BrowserToolsKind, "switches", switchesValue(BROWSER_SWITCHES));
const kernelSwitches = browserPlugin.thingValue(KernelToolsKind, "kernel-switches", switchesValue(KERNEL_SWITCHES));
const absent = deny("Browser: access denied", messages.message("denied"));

/** `reply` as the contract carries it: the frame's bytes beside the JSON. */
function answer(reply: Reply) {
	const frame = reply.state?.frame;
	if (!frame) return { reply: JSON.stringify(reply) };
	return { reply: JSON.stringify({ ...reply, state: { ...reply.state, frame: undefined } }), frame };
}

// SDK errors and Playwright connection logs can contain credential-bearing URLs.
function kernelError(error: unknown): never {
	if (isChordError(error)) throw error;
	let reason = "Kernel request failed. Check your connection and permissions.";
	if (error instanceof APIError && error.status) reason = `Kernel request failed (HTTP ${error.status}).`;
	if (error instanceof Error && error.message.startsWith("Pi is paused"))
		reason = "Pi is paused in this browser. Wait for a person to resume it.";
	throw invalid("args", reason, { message: messages.message("error", reason) });
}

export default defineFacet((host) => {
	serveToolSwitches(host, BrowserToolsKind, BROWSER_SWITCHES, switches);
	serveToolSwitches(host, KernelToolsKind, KERNEL_SWITCHES, kernelSwitches);
	// The engine belongs to this facet, not the page's transient remote hold.
	const installer = new Installer();
	let notices: Writable<Record<string, string>>;
	let live: Writable<LiveBrowsers>;
	let browsers: KernelBrowsers;
	let changing = false;
	let kernel: ReturnType<typeof account>;
	let engine: BrowserEngine | undefined;
	contribute(host, browserPlugin.id("runtime"), (self) => {
		const runtime = self.registry(ServerRuntime);
		live = self.writable<LiveBrowsers>({});
		browsers = new KernelBrowsers(live);
		notices = self.writable<Record<string, string>>({});
		kernel = account(
			self.document(Preferences),
			self.get(Secrets, {}),
			self.get(OneThing, { kind: BrowserToolsKind.name }),
		);
		self.contribute(Http, {
			routes: { [`GET ${approvalPath}`]: { public: true, page: true, handler: approvalPage } },
		});
		self.contribute(CredentialFlows, [kernelFlow(kernel.registration)]);
		self.open(
			async () => {
				engine = new BrowserEngine(localBrowser(join(runtime.value.dataDir, browserPlugin.name), chromium));
				return engine;
			},
			async (opened) => {
				installer.stop();
				await Promise.all([opened.close(), browsers.close()]);
			},
		);
	});
	host.serve(
		Browser,
		({ session }, _principal, { parent, agentThing }, self) => {
			const things = self.get(Things, {});
			const parentKind = self.get(WorkspaceKindOf, { workspace: parent }).kind;
			const workspace = self.get(ShareList, { workspace: session, thing: NO_THING }).list;
			const agent = self.get(ShareList, { workspace: session, thing: agentThing }).list;
			const places = self.get(RolePlaces, {
				under: session,
				kind: SessionWorkspace.name,
				containers: false,
				makes: "",
				activity: true,
			}).list;
			const audience = self.derive([workspace, agent, places], ([here, onAgent, list]) => ({
				owner: soleOwner(session, here.rows, onAgent.rows),
				madeAt: list.rows.find((row) => row.workspace === session)?.activity?.madeAt ?? null,
			}));
			self.on(audience, ({ value }) => browsers.checkSharing(session, value.owner));
			const current = self.derive([parentKind, kernel.prefs, live, audience], ([kind, prefs, active, who]) => {
				const project = kind === Project.name ? parent : session;
				// A running browser keeps its launch bindings, even if another chat edits the default.
				const opened = active[`${project}:${session}`];
				if (opened && (!opened.owner || opened.owner === who.owner)) return { ...opened, authorized: true };
				const selected = selection(prefs.projects, project, who);
				return selected ? { ...selected, key: "kernel" } : null;
			});
			return {
				mode: self.derive([current], ([value]) => (value?.config.kind === "kernel" ? value.key : "local")),
				notice: self.derive([notices], ([values]) => values[session] ?? ""),
				approval: async ({ conversation, id }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!scope.install || !scope.main) return null;
					const { approvals } = browsers.get(session, scope);
					for (const grant of approvals.values()) if (grant.id === id) return grant.links;
					return null;
				},
				invoke: async ({ conversation, key, name, args }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					const saved = current.value;
					if (changing || !scope.agent || !scope.main || saved?.config.kind !== "kernel" || saved.key !== key)
						throw invalid("args", "Kernel tools require the main agent.");
					const active = browsers.get(session, scope);
					const id = active.browserId;
					if (!id || key !== active.key) throw invalid("args", "This browser is no longer active.");
					const call = checkedCall(name, args);
					const target = { id, vaults: saved.config.vaults, tasks: browsers.tasks(session, scope) };
					try {
						let created = false;
						const { result } = await active.pages.run(scope, {
							action: "kernel",
							execute: async (signal) => {
								const response = await execute(kernel.client(), target, call, signal);
								created = response.created;
								if (name === "repl") await active.pages.followVisibleTab(scope.conversation);
								return response.value;
							},
						});
						if (active.closing || current.value?.key !== key) throw invalid("args", "Browser closed.");
						if (!name.includes("vault")) return { reply: JSON.stringify(result ?? null) };
						const { reply, links } = vaultReply(result);
						const pending = observeSpends(result, active.pendingSpends);
						if (!("vault_id" in call.args && "key" in call.args) || name === "vault_item_events")
							return { reply };
						const item = JSON.stringify([call.args.vault_id, call.args.key]);
						const previous = active.approvals.get(item);
						const operation = call.name === "invoke_vault_operation" ? call.args.operation.type : undefined;
						if (operation === "authorize" && pending) return { reply };
						const requested = created || (operation && handoffs.has(operation));
						if (!requested && operation && operation !== "1pw_access_request_status") return { reply };
						if (previous && previous.links[0].url === links[0]?.url) return { reply };
						let approval: string | undefined;
						if (requested && links.length) {
							approval = crypto.randomUUID();
							active.approvals.set(item, { id: approval, links });
						} else if (!active.approvals.delete(item)) return { reply };
						notices.set({ ...notices.value, [session]: crypto.randomUUID() });
						return { reply, approval };
					} catch (error) {
						kernelError(error);
					}
				},
				start: async ({ conversation }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					const saved = current.value;
					const config = saved?.config;
					if (!scope.main || changing) throw invalid("args", "Open the browser in the main Kernel conversation.");
					if (config?.kind !== "kernel" || !saved?.authorized) return "setup_required";
					try {
						await browsers.open(session, scope, config, kernel.client(), saved.owner);
						return "opened";
					} catch (error) {
						kernelError(error);
					}
				},
				stop: async ({ conversation, key }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!scope.main || scope.agent || key !== browsers.get(session, scope).key)
						throw invalid("args", "This browser is no longer active.");
					try {
						await browsers.stop(session);
						return null;
					} catch (error) {
						kernelError(error);
					}
				},
				configure: async ({ conversation, command }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!scope.install) return null;
					const change =
						command.action === "save" || command.action === "disconnect" || command.action === "connect";
					if (change && changing) throw invalid("args", "Browser settings are changing.");
					if (change) changing = true;
					try {
						if (command.action === "disconnect") await browsers.close();
						if (command.action === "save") {
							await browsers.close(scope.project);
							await engine?.release(scope.project);
						}
						const result = await kernel.configure(scope.project, audience.value, command, ctx);
						if (command.action === "read" && scope.main && current.value) result.config = current.value.config;
						return result;
					} catch (error) {
						kernelError(error);
					} finally {
						if (change) changing = false;
					}
				},
				run: async ({ conversation, command, key }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!engine || changing) throw invalid("args", "Browser is not ready");
					if (current.value?.config.kind === "kernel") {
						if (!scope.main || scope.agent || ["upload", "download", "install"].includes(command.action))
							throw invalid("args", "Unavailable in a Kernel browser.");
						const active = browsers.get(session, scope);
						if (active.key !== key) throw invalid("args", "This browser is no longer active.");
						try {
							const reply = await active.pages.run(scope, command);
							if (active.closing || current.value?.key !== key) throw invalid("args", "Browser closed.");
							return answer(reply);
						} catch (error) {
							kernelError(error);
						}
					}
					if (key) throw invalid("args", "The browser mode changed.");
					try {
						if (command.action === "install") {
							if (!scope.install) throw new Error("Only the owner can install Chromium.");
							installer.start();
							return answer({ installation: installer.required });
						}
						if ((command.action === "upload" || command.action === "download") && !scope.files)
							throw new Error("File transfer needs hands-on access to This device.");
						const installation = installer.required;
						if (installation) return answer({ installation });
						return answer(await engine.run(scope, command));
					} catch (error) {
						if (isChordError(error)) throw error;
						const reason = error instanceof Error ? error.message : "Browser action failed";
						throw invalid("args", reason, { message: messages.message("error", reason) });
					}
				},
			};
		},
		{
			admit: ({ session }, principal, self) => {
				const answers = givesTo(self, session, callerOfPrincipal(principal));
				const place = self.get(Workspace, { workspace: session });
				const access = self.get(SessionAccess, { session, callerKey: callerKey(principal) }).answer;
				return self.derive([answers, place.info, access], ([given, info, agent]) =>
					Object.hasOwn(given, session) && info.present && info.parent && agent
						? allow({ parent: info.parent, agentThing: agent.agentThing })
						: absent,
				);
			},
		},
	);
});
