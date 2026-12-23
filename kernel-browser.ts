import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { invalid, type PersonId, type Writable } from "@earendil-works/pi-roam/v1";
import { APIError, type Kernel } from "@onkernel/sdk";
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
	owner?: PersonId;
	pages: Project;
	key: string;
	browserId?: string;
	reconnecting?: boolean;
	pendingFills: number;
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
		const active: Active = {
			project: scope.project,
			owner,
			key: randomUUID(),
			approvals: new VaultApprovals(),
			pendingFills: 0,
			pages: new Project(
				() => this.attach(session, scope, active, api, config),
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

	private async attach(
		session: string,
		scope: Scope,
		active: Active,
		api: Kernel,
		config: Remote,
	): Promise<BrowserSession> {
		const { session_id, cdp_ws_url } = await api.browsers.create(createOptions(config));
		const controller = new AbortController();
		const { signal } = controller;
		let browser: Browser | undefined;
		let gone = false;
		const close = async () => {
			controller.abort();
			try {
				await browser?.close();
			} finally {
				if (!gone) await api.browsers.deleteByID(session_id);
			}
		};

		// Exclusive vault fills revoke customer CDP connections, not the browser session.
		// Retry only the attachment; never replay an operation or launch a replacement.
		const reconnect = async () => {
			if (signal.aborted) return;
			active.reconnecting = true;
			for (let wait = 250; !signal.aborted; wait = Math.min(5000, wait * 2)) {
				try {
					await delay(active.pendingFills ? 250 : wait, undefined, { signal });
					if (active.pendingFills) continue;
					const next = await reattach(api, session_id, signal);
					if (signal.aborted) {
						await next?.close();
						return;
					}
					if (!next) {
						gone = true;
						await this.stop(session);
						return;
					}
					browser = next;
					await active.pages.reconnect(scope.conversation, next.contexts()[0]);
					if (!next.isConnected()) continue;
					next.once("disconnected", reconnect);
					active.reconnecting = false;
					return;
				} catch {
					if (signal.aborted) return;
					if (browser?.isConnected()) await browser.close().catch(() => {});
				}
			}
		};
		try {
			browser = await chromium.connectOverCDP(cdp_ws_url, { timeout: 20_000 });
			const context = browser.contexts()[0];
			const page = context.pages()[0] ?? (await context.newPage());
			await page.setViewportSize(viewport);
			browser.once("disconnected", reconnect);
			active.browserId = session_id;
			if (this.live && !active.closing)
				this.live.set({
					...this.live.value,
					[`${scope.project}:${session}`]: {
						key: active.key,
						config,
						...(active.owner ? { owner: active.owner } : {}),
					},
				});
			return { context, remote: true, close };
		} catch (error) {
			await close();
			throw error;
		}
	}
}

async function reattach(api: Kernel, id: string, signal: AbortSignal) {
	const info = await api.browsers.retrieve(id, {}, { signal, timeout: 5000 }).catch((error) => {
		if (error instanceof APIError && error.status === 404) return null;
		throw error;
	});
	signal.throwIfAborted();
	// The lookup accepts names too. Never follow one to a different session.
	if (info?.session_id !== id || info.deleted_at) return null;
	return chromium.connectOverCDP(info.cdp_ws_url, { timeout: 10_000 });
}
