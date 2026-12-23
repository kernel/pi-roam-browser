import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { BrowserContext, CDPSession, chromium, Page } from "playwright";
import { diagnostics, pageAction } from "./browser-page.ts";
import type { BrowserState, Command, Point, Reply, Scope, Viewport } from "./protocol.ts";

// Before a pane connects, agent-only tabs still need a deterministic viewport.
export const viewport = { width: 1280, height: 800 };
const idleTimeout = 30 * 60 * 1000;
// How long a pane's request waits for a frame before it answers without one: how late a pane without frames learns of
// a pause, a new tab or Pi at work.
const frameWaitMs = 250;
// At most 30 frames a second for one pane: more costs bandwidth nobody sees.
const frameIntervalMs = 33;
const titleIntervalMs = 500;
// A moving page streams as small, slightly soft JPEGs. Chromium's stream has no better format, but its screenshots do: a
// page without a new frame for `stillMs` is sent once more, sharp. That one takes longer to encode, so a single change
// (a click's effect, a blinking caret) waits for it up to `sharpWaitMs` rather than turning soft and sharp again.
const movingQuality = 60;
const sharpQuality = 90;
const stillMs = 200;
const sharpWaitMs = 120;
let revision = 0;

/** What one mounted pane was sent of a tab, and its requests waiting for a newer frame, oldest first. */
type Viewer = { served: number; at: number; waiting: ((frame: boolean) => void)[]; timer?: NodeJS.Timeout };

class Tab {
	readonly id = randomUUID();
	readonly page: Page;
	readonly logs: ReturnType<typeof diagnostics>;
	session?: Promise<CDPSession>;
	timer?: NodeJS.Timeout;
	frame?: Uint8Array<ArrayBuffer>;
	revision = 0;
	fitPane = true;
	scroll?: Point;
	title = "";
	private titleAt = 0;
	private readonly viewers = new Map<string, Viewer>();
	/** The stream's newest picture, as it came, and when: the same one again is no change. */
	private streamed = "";
	private streamedAt = 0;
	private still?: NodeJS.Timeout;
	private late?: NodeJS.Timeout;
	private sharpening = false;

	constructor(page: Page, paused: () => boolean) {
		this.page = page;
		this.logs = diagnostics(page, paused);
	}

	async resize({ width, height }: Viewport) {
		if (![width, height].every((size) => Number.isInteger(size) && size >= 100 && size <= 4096))
			throw new Error("Viewport dimensions must be integers between 100 and 4096");
		const current = this.page.viewportSize();
		if (current?.width === width && current.height === height) return;
		await this.page.setViewportSize({ width, height });
		const session = await this.session;
		await session?.send("Emulation.setVisibleSize", { width, height });
	}

	// A busy page answers late, so a pane's stream shows the last title known and never waits for it.
	refreshTitle() {
		if (performance.now() - this.titleAt < titleIntervalMs) return;
		this.titleAt = performance.now();
		void this.page.title().then(
			(title) => {
				this.title = title;
			},
			() => {},
		);
	}

	/** Whether `id`'s request gets a frame it was not sent yet; waits for one up to `frameWaitMs`. */
	next(id: string, since?: number): Promise<boolean> {
		const viewer = this.viewers.get(id) ?? { served: 0, at: 0, waiting: [] };
		this.viewers.set(id, viewer);
		if (since === undefined) viewer.served = 0; // a new or recovered pane has nothing on screen
		return new Promise((resolve) => {
			const answer = (frame: boolean) => {
				clearTimeout(timer);
				resolve(frame);
			};
			const timer = setTimeout(() => {
				viewer.waiting.splice(viewer.waiting.indexOf(answer), 1);
				resolve(false);
			}, frameWaitMs);
			viewer.waiting.push(answer);
			this.deliver(viewer);
		});
	}

	private deliver(viewer: Viewer) {
		if (viewer.timer || !viewer.waiting.length || !this.frame || viewer.served === this.revision) return;
		const early = viewer.at + frameIntervalMs - performance.now();
		if (early > 0) {
			viewer.timer = setTimeout(() => {
				viewer.timer = undefined;
				this.deliver(viewer);
			}, early);
			return;
		}
		viewer.served = this.revision;
		viewer.at = performance.now();
		viewer.waiting.shift()!(true);
	}

	// Only encode frames for panes that are actively watching. CDP can keep
	// pushing a full stream even for a hidden, animated tab.
	async watch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.stop(), 3000).unref();
		this.session ??= this.start();
		await this.session;
	}

	private async start() {
		const session = await this.page.context().newCDPSession(this.page);
		// Chromium can clamp the backing window to 500 px while the page itself
		// reports 390 px. Match the screencast surface to the input coordinate space.
		await session.send("Emulation.setVisibleSize", this.page.viewportSize() ?? viewport);
		session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
			void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
			const size = this.page.viewportSize();
			// The native window can finish resizing after setVisibleSize and restore
			// Chromium's minimum width. Correct the surface before showing that frame.
			if (size && (metadata.deviceWidth !== size.width || metadata.deviceHeight !== size.height)) {
				void session.send("Emulation.setVisibleSize", size).catch(() => {});
				return;
			}
			this.scroll = { x: metadata.scrollOffsetX, y: metadata.scrollOffsetY };
			if (data === this.streamed) return; // taking the sharp picture makes the stream repeat itself
			const moving = performance.now() - this.streamedAt < stillMs;
			this.streamed = data;
			this.streamedAt = performance.now();
			clearTimeout(this.still);
			clearTimeout(this.late);
			const soft = () => this.publish(Buffer.from(data, "base64"));
			if (moving) {
				soft();
				this.still = setTimeout(() => void this.sharpen(session), stillMs);
			} else {
				this.late = setTimeout(soft, sharpWaitMs);
				void this.sharpen(session);
			}
		});
		await session.send("Page.startScreencast", { format: "jpeg", quality: movingQuality });
		return session;
	}

	private publish(frame: Uint8Array<ArrayBuffer>) {
		this.frame = frame;
		this.revision = ++revision;
		for (const viewer of this.viewers.values()) this.deliver(viewer);
	}

	/** Sends the page as it is now in full quality, unless it changes meanwhile. */
	private async sharpen(session: CDPSession) {
		if (this.sharpening) {
			this.still = setTimeout(() => void this.sharpen(session), stillMs);
			return;
		}
		this.sharpening = true;
		const { streamed } = this;
		try {
			const { data } = await session.send("Page.captureScreenshot", { format: "webp", quality: sharpQuality });
			if (this.streamed !== streamed) return;
			clearTimeout(this.late);
			this.publish(Buffer.from(data, "base64"));
		} catch {
			// The page closed or navigated: the stream's own picture stands.
		} finally {
			this.sharpening = false;
		}
	}

	stop() {
		clearTimeout(this.timer);
		for (const { timer, waiting } of this.viewers.values()) {
			clearTimeout(timer);
			for (const answer of waiting) answer(false);
		}
		this.viewers.clear();
		clearTimeout(this.still);
		clearTimeout(this.late);
		this.streamed = "";
		this.streamedAt = 0;
		void this.session?.then((session) => session.detach()).catch(() => {});
		this.session = undefined;
		this.frame = undefined;
		this.scroll = undefined;
		this.revision = 0;
	}
}

export type BrowserSession = {
	context: BrowserContext;
	remote?: boolean;
	close(): Promise<void>;
};

export type OpenBrowser = (project: string) => Promise<BrowserSession>;

type Group = { tabs: Tab[]; active?: Tab; opening?: Promise<void>; agents: number };

type Operation = { action: "kernel"; execute: (signal: AbortSignal) => Promise<unknown> };

// A persistent Chromium profile can only be opened once. Conversations have
// independent tab groups, but share authentication and the pause: people and agents use
// the pages side by side until someone pauses the agents.
export class Project {
	private groups = new Map<string, Group>();
	private session?: Promise<BrowserSession>;
	private blank?: Page;
	private timer?: NodeJS.Timeout;
	private closing?: Promise<void>;
	private expired = false;
	private access = new AbortController();
	private launch: () => Promise<BrowserSession>;
	private idleMs: number;
	private expire: () => Promise<void>;

	constructor(launch: () => Promise<BrowserSession>, idleMs = idleTimeout, expire = () => this.close()) {
		this.expire = expire;
		this.launch = launch;
		this.idleMs = idleMs;
	}

	private touch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			void this.expire().catch(() => {});
		}, this.idleMs).unref();
	}

	async followVisibleTab(conversation: string) {
		const group = this.groups.get(conversation);
		if (!group || group.tabs.length < 2) return;
		const visible = await Promise.all(
			group.tabs.map(async (tab) =>
				(await tab.page.evaluate(() => document.visibilityState === "visible").catch(() => false))
					? tab
					: undefined,
			),
		);
		const tab = visible.find((t) => t !== undefined);
		if (tab && group.tabs.includes(tab)) group.active = tab;
	}

	async close() {
		if (this.closing) return this.closing;
		clearTimeout(this.timer);
		this.expired = true;
		for (const group of this.groups.values()) for (const tab of group.tabs) tab.stop();
		this.blank = undefined;
		this.groups.clear();
		const session = this.session;
		this.session = undefined;
		if (session) {
			this.closing = session.then(
				(value) => value.close(),
				() => {},
			);
			try {
				await this.closing;
			} finally {
				this.closing = undefined;
			}
		}
	}

	private track(group: Group, page: Page) {
		if (group.tabs.some((tab) => tab.page === page)) return;
		const tab = new Tab(page, () => this.access.signal.aborted);
		group.tabs.push(tab);
		group.active = tab;
		page.on("popup", (popup) => this.track(group, popup));
		page.on("close", () => {
			tab.stop();
			group.tabs.splice(group.tabs.indexOf(tab), 1);
			if (group.active === tab) group.active = group.tabs.at(-1);
		});
	}

	private bind(group: Group, session: BrowserSession) {
		const { context } = session;
		context.setDefaultTimeout(10_000);
		context.setDefaultNavigationTimeout(30_000);
		if (session.remote) {
			for (const page of context.pages()) this.track(group, page);
			context.on("page", (page) => this.track(group, page));
		} else this.blank = context.pages()[0];
	}

	async reconnect(conversation: string, context: BrowserContext) {
		const session = await this.session;
		const group = this.groups.get(conversation);
		if (!session?.remote || !group) return;
		session.context = context;
		this.bind(group, session);
		await this.followVisibleTab(conversation);
	}

	private async create(group: Group, additional = false) {
		this.session ??= this.launch()
			.then((session) => {
				this.bind(group, session);
				return session;
			})
			.catch((error) => {
				this.session = undefined;
				throw error;
			});
		const { context, remote } = await this.session;
		const blank = this.blank;
		this.blank = undefined;
		if (!remote || !group.tabs.length || additional) {
			const page = blank ?? (await context.newPage());
			if (remote) await page.setViewportSize(viewport);
			this.track(group, page);
		}
	}

	private async state(group: Group): Promise<BrowserState> {
		await Promise.all(
			group.tabs.map(async (tab) => {
				tab.title = await tab.page.title().catch(() => "");
			}),
		);
		return this.snapshot(group, false);
	}

	/** What a pane shows, with the newest frame it has not seen. */
	private async watch(group: Group, since?: number, viewer?: string): Promise<BrowserState> {
		const active = group.active;
		await active?.watch();
		for (const tab of group.tabs) tab.refreshTitle();
		const frame = active && viewer ? await active.next(viewer, since) : active?.revision !== since;
		// Another tab may have become active while this one waited.
		return this.snapshot(group, frame && group.active === active);
	}

	private snapshot(group: Group, frame: boolean): BrowserState {
		const active = group.active;
		return {
			tabs: group.tabs.map((tab) => ({ id: tab.id, title: tab.title, url: tab.page.url() })),
			active: active?.id ?? "",
			fitPane: active?.fitPane ?? true,
			viewport: active?.page.viewportSize() ?? viewport,
			control: this.access.signal.aborted ? "paused" : group.agents ? "agent" : "idle",
			revision: active?.revision ?? 0,
			scroll: active?.scroll,
			frame: frame ? active?.frame : undefined,
		};
	}

	async run(scope: Scope, command: Command | Operation): Promise<Reply> {
		const { agent, conversation } = scope;
		const { action } = command;
		if (agent && ["state", "pause", "resume", "install", "fit"].includes(action))
			throw new Error("This action is reserved for people");
		if (this.closing) await this.closing;
		const signal = agent ? this.access.signal : undefined;
		signal?.throwIfAborted();
		const poll = !agent && (action === "state" || action === "diagnostics");
		if (!poll) this.touch();
		if (action === "resume") {
			if (this.access.signal.aborted) {
				const tabs = [...this.groups.values()].flatMap((group) => group.tabs);
				await Promise.all(
					tabs.map((tab) => tab.page.evaluate(() => performance.clearResourceTimings()).catch(() => {})),
				);
				for (const group of this.groups.values()) {
					for (const tab of group.tabs) {
						tab.stop();
						tab.logs.clearPrivate();
					}
				}
				this.access = new AbortController();
			}
			return {};
		}
		if (action === "pause") {
			this.access.abort(new Error("Pi is paused in this browser. Wait for a person to resume it."));
			return {};
		}
		const group: Group = this.groups.get(conversation) ?? { tabs: [], agents: 0 };
		if (this.expired && poll) return command.action === "state" ? { state: await this.state(group) } : { result: [] };
		this.expired = false;
		if (agent) group.agents++;
		try {
			const first = !this.groups.has(conversation);
			if (first) {
				this.touch();
				this.groups.set(conversation, group);
				group.opening = this.create(group).catch((error) => {
					this.groups.delete(conversation);
					throw error;
				});
			}
			await group.opening;
			signal?.throwIfAborted();
			if (!first && (action === "new" || (action === "navigate" && !group.active))) await this.create(group, true);
			signal?.throwIfAborted();
			if (command.action === "kernel") {
				return { result: await command.execute(this.access.signal) };
			}
			return await this.act(group, command, scope.folder, signal);
		} finally {
			if (agent) group.agents--;
			// Never deliver an answer (including an error containing page content)
			// from an operation that was still in flight when someone paused.
			signal?.throwIfAborted();
		}
	}

	private async act(group: Group, command: Command, folder: string, signal?: AbortSignal): Promise<Reply> {
		if (command.action === "state") {
			if (group.active?.fitPane && (command.pane || !group.active.page.viewportSize()))
				await group.active.resize(command.pane ?? viewport);
			return { state: await this.watch(group, command.since, command.viewer) };
		}
		if (command.action === "tabs") return { result: await this.state(group) };
		if (command.action === "switch" || command.action === "close") {
			const tab = group.tabs.find((tab) => tab.id === command.tab);
			if (!tab) throw new Error("Tab not found in this conversation");
			if (command.action === "close") await tab.page.close();
			else {
				if ((await this.session)?.remote) await tab.page.bringToFront();
				group.active = tab;
			}
			return { result: await this.state(group) };
		}
		const tab = group.active;
		if (!tab) throw new Error("Open a new browser tab first");
		if (command.action === "diagnostics") return { result: tab.logs.read(command.panel) };
		if (command.action === "fit") {
			tab.fitPane = true;
			return {};
		}
		if (command.action === "resize") {
			await tab.resize(command);
			tab.fitPane = false;
			return { result: tab.page.viewportSize() };
		}
		return pageAction(tab.page, command, folder, signal);
	}
}

export function localBrowser(root: string, browser: typeof chromium): OpenBrowser {
	return async (project) => {
		const profile = join(root, createHash("sha256").update(project).digest("hex"));
		const context = await browser.launchPersistentContext(profile, {
			channel: "chromium",
			chromiumSandbox: true,
			viewport,
			headless: true,
		});
		return { context, close: () => context.close() };
	};
}

export class BrowserEngine {
	private projects = new Map<string, Project>();
	private open: OpenBrowser;
	private idleMs: number;
	constructor(open: OpenBrowser, idleMs = idleTimeout) {
		this.open = open;
		this.idleMs = idleMs;
	}
	async run(scope: Scope, command: Command): Promise<Reply> {
		let project = this.projects.get(scope.project);
		if (!project) {
			project = new Project(() => this.open(scope.project), this.idleMs);
			this.projects.set(scope.project, project);
		}
		return project.run(scope, command);
	}
	async release(project: string) {
		await this.projects.get(project)?.close();
		this.projects.delete(project);
	}
	async close() {
		await Promise.all([...this.projects.values()].map((project) => project.close()));
		this.projects.clear();
	}
}
