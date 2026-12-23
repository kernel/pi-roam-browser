import { isDeepStrictEqual } from "node:util";
import {
	arr,
	BACKGROUND_CONTEXT,
	bool,
	type Ctx,
	EpochMs,
	epochNow,
	type HandleOf,
	invalid,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	type Reference,
	type Static,
	str,
	type ThingId,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { OneThing } from "@earendil-works/pi-roam/v1/server";
import { saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import type { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import type { Kernel } from "@onkernel/sdk";
import { BrowserToolsKind } from "./contract.ts";
import { type Credential, credentialStore, kernelClient, register } from "./kernel-auth.ts";
import { browserPlugin } from "./plugin.ts";
import { Config, type Configure, Remote, type Settings } from "./settings.ts";

const Connection = obj({ token: str(), thing: str<ThingId>(), org: str(), projects: arr(str()), scopes: arr(str()) });
const Saved = obj({
	project: str(),
	config: Config,
	authorized: bool(),
	owner: opt(PersonId),
});
const PersonalDefault = obj({ owner: PersonId, after: EpochMs, config: opt(Remote) });
const PreferencesSchema = obj({
	clients: arr(obj({ redirect: str(), id: str() })),
	connection: opt(Connection),
	projects: arr(Saved),
	defaults: arr(PersonalDefault),
});
export const Preferences = browserPlugin.document("kernel", {
	version: 3,
	persist: true,
	checkpointWhen: () => true,
	schema: PreferencesSchema,
	initial: () => ({ clients: [], projects: [], defaults: [] }),
	migrate: (old) => {
		// v1 had only project grants. v2 marked one of them as the personal default.
		const previous = old as Omit<PreferencesData, "defaults" | "projects"> & {
			projects: (Static<typeof Saved> & { defaultAfter?: EpochMs })[];
		};
		const defaults: PreferencesData["defaults"] = [];
		const projects = previous.projects.map(({ defaultAfter, ...row }) => {
			if (row.owner && defaultAfter !== undefined && row.config.kind === "kernel" && row.authorized)
				defaults.push({ owner: row.owner, after: defaultAfter, config: row.config });
			return row;
		});
		return { ...previous, projects, defaults };
	},
});

type PreferencesData = Static<typeof PreferencesSchema>;
type Audience = { owner: PersonId | null; madeAt: EpochMs | null };
export function selection(prefs: PreferencesData, project: string, { owner, madeAt }: Audience) {
	const direct = prefs.projects.find((row) => row.project === project);
	if (direct) return !direct.owner || direct.owner === owner ? direct : undefined;
	if (!owner || !madeAt) return undefined;
	// Look up the default at creation, not at first open: a chat may have been inactive through several edits.
	const config = prefs.defaults.findLast((row) => row.owner === owner && madeAt > row.after)?.config;
	return config && { owner, config, authorized: true };
}

function isDefault(prefs: PreferencesData, owner?: PersonId, config?: Config) {
	const latest = prefs.defaults.at(-1);
	return !!owner && config?.kind === "kernel" && latest?.owner === owner && isDeepStrictEqual(config, latest.config);
}

async function options(items: AsyncIterable<{ id?: string; name?: string | null }>) {
	const result = [];
	for await (const { id, name } of items) if (id) result.push({ id, name: name || id });
	return result;
}

export function account(
	prefs: HandleOf<typeof Preferences>,
	secrets: Reference<typeof Secrets>,
	seed: Reference<typeof OneThing>,
) {
	let sdk: Kernel | undefined;
	function client() {
		const connection = prefs.value.connection;
		if (!connection) throw invalid("args", "Connect Kernel in Browser settings.");
		sdk ??= kernelClient(credentialStore(secrets, connection.thing, connection.token));
		return sdk;
	}
	async function registration(redirect: string, signal: AbortSignal) {
		const existing = prefs.value.clients.find((row) => row.redirect === redirect);
		if (existing) return existing.id;
		const id = await register(redirect, signal);
		await prefs.change(
			(draft) => {
				draft.clients.push({ redirect, id });
			},
			withAbortSignal(signal, BACKGROUND_CONTEXT),
		);
		return id;
	}
	async function configure(
		project: string,
		audience: Audience,
		command: Configure,
		ctx: Ctx<PiRoamPrincipal>,
	): Promise<Settings> {
		const current = prefs.value.connection;
		const result: Omit<Settings, "config"> = {};
		if (command.action === "connect") {
			if (ctx.principal?.kind !== "person") throw invalid("args", "Only the owner can configure Kernel.");
			if (current) throw invalid("args", "Disconnect the current Kernel account first.");
			const thing = await until(seed.thing, (id) => id !== "", ctx);
			const { token, metadata } = await saveSignInCredential(
				{
					thing,
					person: ctx.principal.person,
					attempt: command.attempt,
					flow: flowOf(BrowserToolsKind),
					binding: "unbound",
				},
				(value) => {
					const { org, projects, scopes } = value as Credential;
					if (!["browsers:use", "browsers:create", "browsers:delete"].every((s) => scopes.includes(s)))
						throw invalid("args", "Allow Kernel to create, control and close browsers.");
					return { value, metadata: { org, projects, scopes } };
				},
				ctx,
			);
			await prefs.change((draft) => {
				draft.connection = { thing, token, ...metadata };
			}, ctx);
		} else if (command.action === "disconnect" && current) {
			await prefs.change((draft) => {
				delete draft.connection;
				draft.defaults = [];
				for (const row of draft.projects) {
					if (row.config.kind === "local") continue;
					row.authorized = false;
					row.config = { kind: "kernel", vaults: [], proxy: { mode: "auto" } };
				}
			}, ctx);
			sdk = undefined;
			await secrets.remove({ thing: current.thing, token: current.token }, BACKGROUND_CONTEXT);
		} else if (command.action === "save") {
			const next = command.config;
			if (next.kind === "kernel" && !current) throw invalid("args", "Connect Kernel first.");
			const setDefault = next.kind === "kernel" && command.useAsDefault === true;
			if (setDefault && !audience.owner) throw invalid("args", "Only personal sessions can set browser defaults.");
			await prefs.change((draft) => {
				const old = selection(draft, project, audience);
				const owner = setDefault ? audience.owner : old?.owner;
				if (audience.owner && next.kind === "kernel") {
					if (setDefault && !isDefault(draft, audience.owner, next))
						draft.defaults.push({ owner: audience.owner, after: epochNow(), config: next });
					else if (command.useAsDefault === false && isDefault(draft, old?.owner, old?.config))
						draft.defaults.push({ owner: audience.owner, after: epochNow() });
				}
				draft.projects = draft.projects.filter((row) => row.project !== project);
				draft.projects.push({
					project,
					config: next,
					authorized: next.kind === "kernel",
					...(owner && next.kind === "kernel" ? { owner } : {}),
				});
			}, ctx);
		} else if (command.action === "create") {
			const body = { name: command.name };
			const { id, name } =
				command.resource === "profile" ? await client().profiles.create(body) : await client().vaults.upsert(body);
			result.created = { id, name: name || command.name };
		} else if (command.action === "resources" && current) {
			const api = client();
			const can = (scope: string) => current.scopes.includes(scope);
			[result.profiles, result.proxies, result.vaults] = await Promise.all([
				can("profiles:read") ? options(api.profiles.list()) : undefined,
				can("proxies:read") ? options(api.proxies.list()) : undefined,
				can("vaults:read") ? options(api.vaults.list()) : undefined,
			]);
		}
		const connection = prefs.value.connection;
		if (connection) result.account = `${connection.org} · ${connection.projects.join(", ") || "Default project"}`;
		const saved = selection(prefs.value, project, audience);
		if (audience.owner) result.useAsDefault = isDefault(prefs.value, saved?.owner, saved?.config);
		return { ...result, config: saved?.config ?? { kind: "local" } };
	}
	return { client, registration, configure, prefs };
}
