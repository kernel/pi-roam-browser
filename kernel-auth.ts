import { createHash, randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT, invalid, type Reference, type ThingId } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { CredentialFlow } from "@earendil-works/pi-roam/v1/server/auth";
import { type Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { Kernel } from "@onkernel/sdk";
import { BrowserToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

const issuer = "https://auth.onkernel.com";
const resource = "https://api.onkernel.com";
const scope = [
	"openid",
	"browsers:create browsers:use browsers:delete",
	"profiles:create profiles:read profiles:use profiles:write",
	"proxies:read proxies:use",
	"vaults:create vaults:read vaults:use vaults:write vaults:delete",
	"vault_provider_configs:use auth_connections:use credentials:use credential_providers:use",
	"tasks:create tasks:read tasks:write",
].join(" ");

export type Credential = {
	client: string;
	access: string;
	refresh: string;
	expiresAt: number;
	org: string;
	projects: string[];
	scopes: string[];
};

export async function register(redirect: string, signal: AbortSignal): Promise<string> {
	const response = await fetch(`${issuer}/register`, {
		method: "POST",
		signal,
		redirect: "error",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: "Pi Roam Browser",
			redirect_uris: [redirect],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
		}),
	});
	if (!response.ok) throw new Error("Kernel registration failed.");
	const { client_id } = await response.json();
	if (!client_id) throw new Error("Kernel returned no client ID.");
	return client_id;
}

async function exchange(client: string, grant: Record<string, string>, signal: AbortSignal): Promise<Credential> {
	const response = await fetch(`${issuer}/token`, {
		method: "POST",
		redirect: "error",
		signal,
		body: new URLSearchParams({ client_id: client, resource, ...grant }),
	});
	if (!response.ok) throw new Error("Reconnect your Kernel account.");
	const token = await response.json();
	if (!token.access_token || !token.refresh_token || !token.expires_in || !token.org_id)
		throw new Error("Incomplete Kernel grant.");
	return {
		client,
		access: token.access_token,
		refresh: token.refresh_token,
		expiresAt: Date.now() / 1000 + token.expires_in,
		org: token.org_id,
		projects: token.projects ?? [],
		scopes: token.scope.split(" "),
	};
}

export function kernelFlow(clientFor: (redirect: string, signal: AbortSignal) => Promise<string>) {
	return {
		flow: flowOf(BrowserToolsKind),
		methods: [{ method: "oauth", label: messages.message("connect"), browser: true }],
		async run(interaction) {
			const { signal } = interaction;
			const state = randomBytes(32).toString("base64url");
			const verifier = randomBytes(32).toString("base64url");
			const callback = await interaction.catchRedirect?.({ accepts: { type: "any" }, state, signal });
			if (!callback) throw new Error("Open Pi over HTTPS or localhost to connect Kernel.");
			const client = await clientFor(callback.uri, signal);
			const params = new URLSearchParams({
				client_id: client,
				redirect_uri: callback.uri,
				scope,
				resource,
				state,
				response_type: "code",
				code_challenge_method: "S256",
				code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			});
			interaction.notify({
				type: "auth_url",
				url: `${issuer}/authorize?${params}`,
				instructions: "Return to Pi after signing in to Kernel.",
			});
			const returned = new URL(await callback.wait()).searchParams;
			const code = returned.get("code");
			if (!code || returned.get("state") !== state || returned.get("iss") !== issuer)
				throw new Error("Kernel sign-in failed.");
			return exchange(
				client,
				{ grant_type: "authorization_code", code, redirect_uri: callback.uri, code_verifier: verifier },
				signal,
			);
		},
	} satisfies CredentialFlow;
}

export function credentialStore(secrets: Reference<typeof Secrets>, thing: ThingId, token: string) {
	return {
		read: () =>
			withSecret(
				secrets,
				{ thing, token },
				(bytes) => JSON.parse(new TextDecoder().decode(bytes)) as Credential,
				BACKGROUND_CONTEXT,
			),
		async write(credential: Credential) {
			const value = new TextEncoder().encode(JSON.stringify(credential));
			try {
				await secrets.replace({ thing, token, value }, BACKGROUND_CONTEXT);
			} finally {
				value.fill(0);
			}
		},
	};
}

// Keep one SDK client per connection. Its token cache serializes provider calls, including forced refreshes on 401.
export function kernelClient(store: ReturnType<typeof credentialStore>) {
	let first = true;
	return new Kernel({
		baseURL: resource,
		maxRetries: 0,
		logLevel: "off",
		credentials: async (options) => {
			let credential = await store.read();
			if (!first || options?.forceRefresh || credential.expiresAt <= Date.now() / 1000 + 60) {
				if (!credential.refresh) throw invalid("args", "Reconnect your Kernel account in Browser settings.");
				// Replaying an already consumed refresh token revokes its family, even after a crash.
				await store.write({ ...credential, refresh: "" });
				try {
					credential = await exchange(
						credential.client,
						{ grant_type: "refresh_token", refresh_token: credential.refresh },
						AbortSignal.timeout(30_000),
					);
				} catch (error) {
					// Only a failed connection proves the issuer never received this generation.
					const cause = error instanceof TypeError ? error.cause : undefined;
					if (
						cause &&
						typeof cause === "object" &&
						"code" in cause &&
						["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"].includes(String(cause.code))
					)
						await store.write(credential);
					throw error;
				}
				await store.write(credential);
			}
			first = false;
			return { token: credential.access, expiresAt: credential.expiresAt };
		},
	});
}
