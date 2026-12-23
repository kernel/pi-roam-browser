import { randomUUID } from "node:crypto";
import { invalid, type PersonId, type Writable } from "@earendil-works/pi-roam/v1";
import type { Kernel } from "@onkernel/sdk";
import { type Browser, chromium } from "playwright";
import { type BrowserSession, Project, viewport } from "./engine.ts";
import type { Scope } from "./protocol.ts";
import type { Remote } from "./settings.ts";
import { VaultApprovals } from "./vault.ts";

export function createOptions(config: Remote): Kernel.BrowserCreateParams {
	return {
		challenge_handling: { enabled: true },
		proxy: config.proxy,
		profile: config.profile ? { id: config.profile, save_changes: true } : undefined,
		vaults: config.vaults.map((id) => ({ id })),
		timeout_seconds: 1800,
	};
}

export type LiveBrowsers = Record<string, { key: string; config: Remote; owner?: PersonId }>;

type LiveState = Pick<Writable<LiveBrowsers>, "value" | "set">;

type Active = {
	project: string;
	profile?: string;
	owner?: PersonId;
	pages: Project;
	key: string;
	browserId?: string;
	approvals: VaultApprovals;
	closing?: Promise<void>;
};

/** A remote browser has one REPL, so its pages belong to one session's main conversation. */
export class KernelBrowsers {
	private goals = new Map<string, Set<string>>();
	tasks(session: string, scope: Scope) {
		const key = `${scope.project}:${session}`;
		let tasks = this.goals.get(key);
		if (!tasks) {
			tasks = new Set();
			this.goals.set(key, tasks);
		}
		return tasks;
	}
	private sessions = new Map<string, Active>();
	private live?: LiveState;
	constructor(live: LiveState) {
		this.live = live;
	}

	get(session: string, scope: Scope) {
		const active = this.sessions.get(session);
		if (active?.project !== scope.project || active.closing) throw invalid("args", "Open the Kernel browser first.");
		return active;
	}

	async checkSharing(session: string, owner: PersonId | null) {
		const active = this.sessions.get(session);
		if (active?.owner && active.owner !== owner) await this.stop(session);
	}
	async open(session: string, scope: Scope, config: Remote, api: Kernel, owner?: PersonId) {
		const previous = this.sessions.get(session);
		if (previous && (previous.project !== scope.project || previous.owner !== owner)) await this.stop(session);
		const existing = this.sessions.get(session);
		if (existing) return this.get(session, scope).pages.run(scope, { action: "tabs" });
		if (config.profile && [...this.sessions.values()].some((value) => value.profile === config.profile))
			throw invalid(
				"args",
				"Another chat is using this saved profile. In that chat (check Archive), choose Browser → Close browser, then retry. Closing the tab does not release the profile. The browser closes after 30 minutes idle.",
			);
		const active: Active = {
			project: scope.project,
			profile: config.profile,
			owner,
			key: randomUUID(),
			approvals: new VaultApprovals(),
			pages: new Project(
				() =>
					attach(
						api,
						config,
						(id) => {
							active.browserId = id;
							if (this.live && !active.closing)
								this.live.set({
									...this.live.value,
									[`${scope.project}:${session}`]: { key: active.key, config, ...(owner ? { owner } : {}) },
								});
						},
						() => void this.stop(session).catch(() => {}),
					),
				undefined,
				() => this.stop(session),
			),
		};
		this.sessions.set(session, active);
		try {
			return await active.pages.run(scope, { action: "tabs" });
		} catch (error) {
			await this.stop(session);
			throw error;
		}
	}
	private forget(session: string, active: Active) {
		if (this.sessions.get(session) !== active) return;
		this.sessions.delete(session);
		if (!this.live) return;
		const next = { ...this.live.value };
		delete next[`${active.project}:${session}`];
		this.live.set(next);
	}
	async stop(session: string) {
		const active = this.sessions.get(session);
		if (!active) return;
		active.closing ??= active.pages.close().finally(() => this.forget(session, active));
		await active.closing;
	}
	shutdown() {
		// The host has already released its writable state when it closes the plugin.
		this.live = undefined;
		return this.close();
	}
	async close(project?: string) {
		if (!project) this.goals.clear();
		await Promise.all(
			[...this.sessions].filter(([, a]) => !project || a.project === project).map(([id]) => this.stop(id)),
		);
	}
}

async function attach(
	api: Kernel,
	config: Remote,
	ready: (id: string) => void,
	disconnected: () => void,
): Promise<BrowserSession> {
	const { session_id, cdp_ws_url } = await api.browsers.create(createOptions(config));
	let browser: Browser | undefined;
	const close = async () => {
		browser?.off("disconnected", disconnected);
		try {
			await browser?.close();
		} finally {
			await api.browsers.deleteByID(session_id);
		}
	};
	try {
		browser = await chromium.connectOverCDP(cdp_ws_url, { timeout: 20_000 });
		const context = browser.contexts()[0];
		const page = context.pages()[0] ?? (await context.newPage());
		await page.setViewportSize(viewport);
		browser.once("disconnected", disconnected);
		ready(session_id);
		return { context, remote: true, close };
	} catch (error) {
		await close();
		throw error;
	}
}
