import { browserPlugin } from "./plugin.ts";

export const messages = browserPlugin.messages({
	en: {
		title: "Browser",
		connect: "Connect Kernel",
		tools: "Browser tools",
		note: "Control Chromium beside the conversation. Tabs share project sign-ins. Pausing Pi stops agents across the project.",
		hidden: "Agents cannot control the browser.",
		denied: "Browser requires permission to message this session and a working folder on This device.",
		error: (reason: string) => reason,
		tool: (label: string) => label,
	},
});
