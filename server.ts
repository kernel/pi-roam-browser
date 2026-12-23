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
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { callerOfPrincipal, givesTo, OneThing, ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows } from "@earendil-works/pi-roam/v1/server/auth";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import { chromium } from "playwright";
import { browserScope } from "./access.ts";
import { account, Preferences } from "./account.ts";
import { BROWSER_SWITCHES, Browser, BrowserToolsKind } from "./contract.ts";
import { BrowserEngine, localBrowser } from "./engine.ts";
import { Installer } from "./installer.ts";
import { kernelFlow } from "./kernel-auth.ts";
import { KernelBrowsers } from "./kernel-browser.ts";
import { messages } from "./messages.ts";
import { browserPlugin } from "./plugin.ts";
import type { Reply } from "./protocol.ts";

const switches = browserPlugin.thingValue(BrowserToolsKind, "switches", switchesValue(BROWSER_SWITCHES));
const present = allow({});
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
	const reason = "Kernel request failed. Check your connection and permissions.";
	throw invalid("args", reason, { message: messages.message("error", reason) });
}

export default defineFacet((host) => {
	serveToolSwitches(host, BrowserToolsKind, BROWSER_SWITCHES, switches);
	// The engine belongs to this facet, not the page's transient remote hold.
	const installer = new Installer();
	let live: Writable<Record<string, string>>;
	let browsers: KernelBrowsers;
	let changing = false;
	let kernel: ReturnType<typeof account>;
	let engine: BrowserEngine | undefined;
	contribute(host, browserPlugin.id("runtime"), (self) => {
		const runtime = self.registry(ServerRuntime);
		live = self.writable<Record<string, string>>({});
		browsers = new KernelBrowsers(live);
		kernel = account(
			self.document(Preferences),
			self.get(Secrets, {}),
			self.get(OneThing, { kind: BrowserToolsKind.name }),
		);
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
		({ session }, _principal, _admitted, self) => {
			const things = self.get(Things, {});
			const place = self.get(Workspace, { workspace: session });
			return {
				mode: self.derive([place.info, kernel.prefs, live], ([info, prefs, active]) => {
					const remote = prefs.projects.some(
						(p) => p.project === session || (info.present && p.project === info.parent),
					);
					return remote ? (active[session] ?? "kernel") : "local";
				}),
				start: async ({ conversation }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					const config = kernel.config(scope.project);
					if (!scope.main || changing || config.kind !== "kernel")
						throw invalid("args", "Open the browser in the main Kernel conversation.");
					try {
						await browsers.open(session, scope, config, kernel.client());
						return null;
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
						return await kernel.configure(scope.project, command, ctx);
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
				return self.derive([answers], ([given]) => (Object.hasOwn(given, session) ? present : absent));
			},
		},
	);
});
