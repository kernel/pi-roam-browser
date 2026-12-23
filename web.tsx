import { checkValue, defineFacet, type SessionId, Translations, uuidv7 } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import {
	CheckRow,
	ErrorLine,
	PublicIcon,
	plugin,
	SettingsIcon,
	useAction,
	useHeld,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { type SwitchLabel, switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { ConversationPicker } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	type AttachReport,
	ComposerParts,
	entryRenderer,
	SessionParts,
	type SidePartProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { ApprovalCard } from "./approval.tsx";
import { BrowserSettings, KernelSetup } from "./browser-settings.tsx";
import { Approval, BROWSER_SWITCHES, Browser, BrowserToolsKind, KernelToolsKind, kernelSetup } from "./contract.ts";
import { feedback } from "./feedback.ts";
import { KERNEL_SWITCHES } from "./kernel-tools.ts";
import { messages } from "./messages.ts";
import styles from "./pane.module.css";
import { BrowserPane } from "./pane.tsx";
import { browserPlugin } from "./plugin.ts";
import type { Annotation, Command, Reply } from "./protocol.ts";
import type { Configure, Settings } from "./settings.ts";

type BrowserRoute = ConversationKey | typeof kernelSetup | undefined;
const token = plugin(browserPlugin.name).sidePart<BrowserRoute>("pane");
const labels = Object.fromEntries(
	BROWSER_SWITCHES.map((name) => [name, { label: messages.message("tool", name[0].toUpperCase() + name.slice(1)) }]),
) as Record<(typeof BROWSER_SWITCHES)[number], SwitchLabel>;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	entryRenderer(self, Approval, ApprovalCard);
	self.contribute(SessionParts, [
		sidePart({
			token,
			title: messages.message("title"),
			icon: PublicIcon,
			component: BrowserView,
			keepMounted: true,
			route: {
				parse: (segments) => {
					const [value] = segments;
					if (
						segments.length > 1 ||
						(value !== undefined && value !== kernelSetup && checkValue(ConversationKey, value) !== undefined)
					)
						return undefined;
					return { value: value as BrowserRoute, inner: [] };
				},
				format: (value) => (value === undefined ? [] : [value]),
			},
		}),
	]);
	const headings: Record<string, string> = {
		open: "Browser",
		list_vaults: "Browser vaults",
		create_task: "Browser tasks",
		list_report_types: "Browser reports",
	};
	switchesPage(self, KernelToolsKind, {
		makeRow: CheckRow,
		icon: PublicIcon,
		switches: KERNEL_SWITCHES,
		labels: Object.fromEntries(
			KERNEL_SWITCHES.map((name) => [
				name,
				{
					label: messages.message("tool", name[0].toUpperCase() + name.slice(1).replaceAll("_", " ")),
					heading: headings[name] ? messages.message("tool", headings[name]) : undefined,
				},
			]),
		) as Record<(typeof KERNEL_SWITCHES)[number], SwitchLabel>,
		title: messages.message("tool", "Kernel browser tools"),
		note: messages.message("tool", "The main agent can open Kernel setup. Browser tools are available after launch."),
		hiddenLine: messages.message("hidden"),
	});
	switchesPage(self, BrowserToolsKind, {
		makeRow: CheckRow,
		icon: PublicIcon,
		switches: BROWSER_SWITCHES,
		labels,
		title: messages.message("tools"),
		note: messages.message("note"),
		hiddenLine: messages.message("hidden"),
	});
});

function BrowserView({ session, conversation, route }: SidePartProps<BrowserRoute>) {
	const setup = route.value === kernelSetup;
	const active = setup ? conversation : (route.value ?? conversation);
	return (
		<div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, flex: 1, minWidth: 0 }}>
			<Connected
				key={`${session}:${active}:${setup}`}
				session={session}
				conversation={active}
				pick={route.go}
				finishSetup={setup ? () => route.replace(active) : undefined}
			/>
		</div>
	);
}

const none = [] as const;
const readBrowser = ["mode", "notice"] as const;
function Connected({
	session,
	conversation,
	pick,
	finishSetup,
}: {
	session: SessionId;
	conversation: ConversationKey;
	pick: (key: ConversationKey) => void;
	finishSetup?: () => void;
}) {
	const hold = useHeld(Browser, { session }, readBrowser);
	const browser = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(browser);
	const launch = useAction(browser);
	const [settings, setSettings] = useState<Settings | null>();
	const [editing, setEditing] = useState<"settings" | "kernel" | undefined>(finishSetup ? "kernel" : undefined);
	function closeSettings() {
		if (finishSetup) finishSetup();
		else setEditing(undefined);
	}
	async function configure(command: Configure) {
		const result = await overlap((ctx) => browser!.plain.configure({ conversation, command }, ctx));
		if (result.kind === "failed") throw new Error(result.error);
		if (!result.value) throw new Error("Only the owner can configure the browser.");
		setSettings(result.value);
		return result.value;
	}
	const ready = browser ? `${browser.data.mode}:${browser.data.notice}` : undefined;
	const read = useEffectEvent(() => configure({ action: "read" }));
	useEffect(() => {
		if (ready !== undefined) void read().catch(() => setSettings(null));
	}, [ready]);
	const feed = useHeld(AgentConversation, { session, conversation }, none);
	const sender = feed.kind === "ready" ? feed.held : undefined;
	const submit = useAction(sender);
	const parts = useRegistry(ComposerParts);
	const files = parts?.get("pi.files.attach")?.value;
	const Attacher = files?.slot === "attach" ? files.component : undefined;
	const [upload, setUpload] = useState<AttachReport>({ kind: "loading" });
	const where = useMemo(() => ({ workspace: session, session, conversation }), [session, conversation]);
	if (finishSetup && browser && !settings)
		return (
			<div className={styles.empty}>
				{settings === null ? "Ask the Pi owner to finish Kernel setup." : "Loading Kernel settings…"}
			</div>
		);
	if (!browser) {
		if (hold.kind === "loading") return null;
		return (
			<ErrorLine
				text={
					hold.kind === "failed"
						? hold.error
						: hold.kind === "unavailable"
							? (hold.why ?? "Browser unavailable")
							: undefined
				}
			/>
		);
	}
	const remote = browser.plain;
	async function openKernel() {
		const result = await launch.run((ctx) => remote.start({ conversation }, ctx));
		if (result.kind === "done" && result.value === "setup_required") setEditing("kernel");
		if (finishSetup && result.kind === "failed") throw new Error(result.error);
	}
	const { mode } = browser.data;
	const local = mode === "local";
	async function run(command: Command): Promise<Reply> {
		const result = await overlap((ctx) => remote.run({ conversation, command, key: local ? undefined : mode }, ctx));
		if (result.kind === "failed") throw new Error(result.error);
		const reply: Reply = JSON.parse(result.value.reply);
		if (reply.state) reply.state.frame = result.value.frame as Uint8Array<ArrayBuffer> | undefined;
		return reply;
	}
	async function send(annotations: Annotation[], message: string) {
		const channel = sender?.can.send;
		if (!channel) throw new Error("You cannot send to this conversation.");
		if (!Attacher || upload.kind !== "attach")
			throw new Error(upload.kind === "none" ? upload.why : "File attachments are not available.");
		// Recheck the session before sharing captured content. A share may have changed since capture.
		await run({ action: "state" });
		const parts = await feedback(annotations, message, upload.attach);
		const result = await submit.run((ctx) => channel.submit({ parts, whenBusy: "steer", requestId: uuidv7() }, ctx));
		if (result.kind !== "done")
			throw new Error(result.kind === "failed" ? result.error : "Sending feedback is already in progress.");
	}
	return (
		<>
			{Attacher && <Attacher where={where} report={setUpload} />}
			<div className={styles.browserTop}>
				<ConversationPicker session={session} value={conversation} onPick={pick} />
				{!local && mode !== "kernel" && (
					<button
						type="button"
						disabled={launch.pending}
						onClick={() => void launch.run((ctx) => remote.stop({ conversation, key: mode }, ctx))}
					>
						Close browser
					</button>
				)}
				{settings && (
					<button
						type="button"
						title="Browser settings"
						aria-label="Browser settings"
						onClick={() => (editing ? closeSettings() : setEditing("settings"))}
					>
						<SettingsIcon size={16} />
					</button>
				)}
			</div>
			{!local &&
				mode !== "kernel" &&
				settings?.links?.map(({ label, url }) => (
					<a href={url} key={url} target="_blank" rel="noreferrer">
						Kernel · {label.replaceAll("_", " ")} ↗
					</a>
				))}
			{editing && settings ? (
				<BrowserSettings
					initial={settings}
					startOnKernel={editing === "kernel"}
					configure={configure}
					close={closeSettings}
					openAfterSave={finishSetup ? openKernel : undefined}
				/>
			) : mode === "kernel" ? (
				<div className={styles.pane}>
					<div className={styles.empty}>
						<button
							type="button"
							disabled={launch.pending}
							className={styles.primary}
							onClick={() => void openKernel()}
						>
							{launch.pending ? "Opening…" : "Open Kernel browser"}
						</button>
						<ErrorLine text={launch.error} />
					</div>
				</div>
			) : (
				<BrowserPane
					key={mode}
					run={run}
					send={send}
					remote={!local}
					kernelSetup={
						settings && <KernelSetup initial={settings} configure={configure} open={() => setEditing("kernel")} />
					}
				/>
			)}
		</>
	);
}
