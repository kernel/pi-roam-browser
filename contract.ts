import {
	bytes,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	str,
	union,
	unknown,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { KERNEL_SWITCHES } from "./kernel-tools.ts";
import { browserPlugin } from "./plugin.ts";
import { Command } from "./protocol.ts";
import { Configure, Settings } from "./settings.ts";

export const BROWSER_SWITCHES = [
	"new",
	"navigate",
	"select",
	"close",
	"back",
	"forward",
	"reload",
	"tabs",
	"read",
	"screenshot",
	"resize",
	"click",
	"fill",
	"type",
	"key",
	"mouse",
	"scroll",
	"evaluate",
	"diagnostics",
	"inspect",
	"upload",
	"download",
] as const;
export const BrowserToolsKind = browserPlugin.thing("tools", toolSwitches(BROWSER_SWITCHES, "Browser tools"));

export const KernelToolsKind = browserPlugin.thing("kernel", toolSwitches(KERNEL_SWITCHES, "Kernel browser tools"));
export const Browser = browserPlugin.remote("browser", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({ parent: WorkspaceId }),
	state: { mode: str(), notice: str() },
	methods: {
		invoke: method(
			obj({ conversation: ConversationKey, key: str(), name: oneOf(...KERNEL_SWITCHES), args: unknown() }),
			str(),
		),
		start: method(obj({ conversation: ConversationKey })),
		stop: method(obj({ conversation: ConversationKey, key: str() })),
		configure: method(obj({ conversation: ConversationKey, command: Configure }), union([Settings, nul()])),
		/** Answers the `Reply` as JSON, and its state's frame beside it: bytes cross a link as they are, never as base64. */
		run: method(
			obj({ conversation: ConversationKey, command: Command, key: opt(str()) }),
			obj({ reply: str(), frame: opt(bytes()) }),
		),
	},
});
