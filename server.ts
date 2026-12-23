import { join } from "node:path";
import {
	allow,
	contribute,
	defineFacet,
	deny,
	invalid,
	isChordError,
	Workspace,
	type Writable,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
	callerOfPrincipal,
	givesTo,
	Http,
	OneThing,
	ServerRuntime,
	Things,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows } from "@earendil-works/pi-roam/v1/server/auth";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { APIError } from "@onkernel/sdk";
import { chromium } from "playwright";
import { browserScope } from "./access.ts";
import { account, Preferences } from "./account.ts";
import { approvalPage } from "./approval-page.ts";
import { approvalPath, BROWSER_SWITCHES, Browser, BrowserToolsKind, KernelToolsKind } from "./contract.ts";
import { BrowserEngine, localBrowser } from "./engine.ts";
import { Installer } from "./installer.ts";
import { checkedCall, execute, vaultReply } from "./kernel-api.ts";
import { kernelFlow } from "./kernel-auth.ts";
import { KernelBrowsers } from "./kernel-browser.ts";
import { KERNEL_SWITCHES } from "./kernel-tools.ts";
import { messages } from "./messages.ts";
import { browserPlugin } from "./plugin.ts";
import type { Reply } from "./protocol.ts";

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
	let live: Writable<Record<string, string>>;
	let browsers: KernelBrowsers;
	let changing = false;
	let kernel: ReturnType<typeof account>;
	let engine: BrowserEngine | undefined;
	contribute(host, browserPlugin.id("runtime"), (self) => {
		const runtime = self.registry(ServerRuntime);
		live = self.writable<Record<string, string>>({});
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
		({ session }, _principal, { parent }, self) => {
			const things = self.get(Things, {});
			const parentKind = self.get(WorkspaceKindOf, { workspace: parent }).kind;
			return {
				mode: self.derive([parentKind, kernel.prefs, live], ([kind, prefs, active]) => {
					const project = kind === Project.name ? parent : session;
					if (!prefs.projects.some((p) => p.project === project)) return "local";
					return active[`${project}:${session}`] ?? "kernel";
				}),
				notice: self.derive([notices], ([values]) => values[session] ?? ""),
				approval: async ({ conversation, id }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!scope.install || !scope.main) return null;
					const { approvals } = browsers.get(session, scope);
					for (const grant of approvals.values()) if (grant.id === id) return grant.reference;
					return null;
				},
				invoke: async ({ conversation, key, name, args }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					const config = kernel.config(scope.project);
					if (changing || !scope.agent || !scope.main || config.kind !== "kernel")
						throw invalid("args", "Kernel tools require the main agent.");
					const active = browsers.get(session, scope);
					const id = active.browserId;
					if (!id || key !== active.key) throw invalid("args", "This browser is no longer active.");
					const call = checkedCall(name, args);
					const target = { id, vaults: config.vaults, tasks: browsers.tasks(session, scope) };
					try {
						const { result } = await active.pages.run(scope, {
							action: "kernel",
							execute: async (signal) => {
								const value = await execute(kernel.client(scope.project), target, call, signal);
								if (name === "repl") await active.pages.followVisibleTab(scope.conversation);
								return value;
							},
						});
						if (active.closing) throw invalid("args", "Browser closed.");
						if (!name.includes("vault")) return { reply: JSON.stringify(result ?? null) };
						const links: { label: string; url: string }[] = [];
						const { reply, reference } = vaultReply(result, (label, url) => links.push({ label, url }));
						let approval: string | undefined;
						let changed = false;
						if ("vault_id" in call.args && "key" in call.args && name !== "vault_item_events") {
							const item = JSON.stringify([call.args.vault_id, call.args.key]);
							if (reference && active.approvals.get(item)?.reference !== reference) {
								approval = crypto.randomUUID();
								active.approvals.set(item, { id: approval, reference });
								changed = true;
							} else if (!reference) changed = active.approvals.delete(item);
						}
						if (links.length) active.links = links;
						if (links.length || changed) notices.set({ ...notices.value, [session]: crypto.randomUUID() });
						return { reply, approval };
					} catch (error) {
						kernelError(error);
					}
				},
				start: async ({ conversation }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					const config = kernel.config(scope.project);
					if (!scope.main || changing) throw invalid("args", "Open the browser in the main Kernel conversation.");
					if (config.kind !== "kernel" || !kernel.authorized(scope.project)) return "setup_required";
					try {
						await browsers.open(session, scope, config, kernel.client(scope.project));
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
						const result = await kernel.configure(scope.project, command, ctx);
						if (command.action === "read" && scope.main) result.links = browsers.links(session, scope);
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
					if (kernel.config(scope.project).kind === "kernel") {
						if (!scope.main || scope.agent || ["upload", "download", "install"].includes(command.action))
							throw invalid("args", "Unavailable in a Kernel browser.");
						const active = browsers.get(session, scope);
						if (active.key !== key) throw invalid("args", "This browser is no longer active.");
						try {
							return answer(await active.pages.run(scope, command));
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
				return self.derive([answers, place.info], ([given, info]) =>
					Object.hasOwn(given, session) && info.present && info.parent ? allow({ parent: info.parent }) : absent,
				);
			},
		},
	);
});
