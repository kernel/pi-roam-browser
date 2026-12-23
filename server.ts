import { join } from "node:path";
import { allow, contribute, defineFacet, deny, invalid, isChordError } from "@earendil-works/pi-roam/v1";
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

export default defineFacet((host) => {
	serveToolSwitches(host, BrowserToolsKind, BROWSER_SWITCHES, switches);
	// The engine belongs to this facet, not the page's transient remote hold.
	const installer = new Installer();
	let kernel: ReturnType<typeof account>;
	let engine: BrowserEngine | undefined;
	contribute(host, browserPlugin.id("runtime"), (self) => {
		const runtime = self.registry(ServerRuntime);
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
				await opened.close();
			},
		);
	});
	host.serve(
		Browser,
		({ session }, _principal, _admitted, self) => {
			const things = self.get(Things, {});
			return {
				configure: async ({ conversation, command }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!scope.install) return null;
					try {
						return await kernel.configure(scope.project, command, ctx);
					} catch (error) {
						if (isChordError(error)) throw error;
						throw invalid("args", "Kernel request failed. Check your connection and permissions.");
					}
				},
				run: async ({ conversation, command }, ctx) => {
					const scope = await browserScope(things, session, conversation, ctx);
					if (!engine) throw invalid("args", "Browser is not ready");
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
