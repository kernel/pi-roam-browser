import {
	arr,
	bytes,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	ThingId,
	union,
	unknown,
	WorkspaceId,
	whileFollowed,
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
export const kernelSetup = "kernel-setup";
export const approvalPath = browserPlugin.route("onepassword");
export const approvalPrefix = "onepassword://grant-brokered-access?access_request_reference=";
const ApprovalLinks = arr(obj({ label: str(), url: str() }));
export type ApprovalLinks = Static<typeof ApprovalLinks>;
export type ApprovalData = { id: string };
export const Approval = browserPlugin.entry<ApprovalData>("onepassword-approval");
export const Browser = browserPlugin.remote("browser", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({ parent: WorkspaceId, agentThing: ThingId }),
	state: { mode: whileFollowed(str()), notice: str() },
	methods: {
		invoke: method(
			obj({ conversation: ConversationKey, key: str(), name: oneOf(...KERNEL_SWITCHES), args: unknown() }),
			obj({ reply: str(), approval: opt(str()) }),
		),
		approval: method(obj({ conversation: ConversationKey, id: str() }), union([ApprovalLinks, nul()])),
		start: method(obj({ conversation: ConversationKey }), oneOf("opened", "setup_required")),
		stop: method(obj({ conversation: ConversationKey, key: str() })),
		configure: method(obj({ conversation: ConversationKey, command: Configure }), union([Settings, nul()])),
		/** Answers the `Reply` as JSON, and its state's frame beside it: bytes cross a link as they are, never as base64. */
		run: method(
			obj({ conversation: ConversationKey, command: Command, key: opt(str()) }),
			obj({ reply: str(), frame: opt(bytes()) }),
		),
	},
});
