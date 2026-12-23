import { randomUUID } from "node:crypto";
import { type ApprovalLinks, approvalPrefix } from "./contract.ts";
import type { KernelCall } from "./kernel-tools.ts";

const handoffs = new Set([
	"restart_verification",
	"prepare_checkout",
	"collect",
	"1pw_create_access_request",
	"1pw_recover",
	"add_payment_method",
	"link_balance_setup",
]);

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

const labels = new Map([
	["1password_oauth", "Connect 1Password"],
	["link_oauth", "Connect Link"],
	["shop_pay_oauth", "Connect Shop Pay"],
	["collect", "Enter credentials"],
	["card_enrollment", "Add payment method"],
	["spend_approval", "Review payment"],
]);

// Only the requested item's own action, never a list, expansion or event history.
function approvalLinks(item: unknown): ApprovalLinks {
	if (!record(item)) return [];
	const links: ApprovalLinks = [];
	function offer(label: string | undefined, url: unknown) {
		if (label && typeof url === "string" && url.startsWith("https://")) links.push({ label, url });
	}
	if (item.type === "link_balance_setup") offer("Set up Link balance", item.url);
	const source = item.type === "add_payment_method" && record(item.payment_method) ? item.payment_method : item;
	const action = source.action;
	if (record(action) && typeof action.name === "string") {
		const { name, url, connect_url } = action;
		if (name === "1password_access_approval" && typeof url === "string" && url.startsWith(approvalPrefix)) {
			const ref = url.slice(approvalPrefix.length);
			if (/^[a-zA-Z0-9_-]+$/.test(ref) && ref.length <= 65536) links.push({ label: "Review in 1Password", url });
		} else offer(labels.get(name), url);
		if (name === "1password_oauth" && connect_url !== url) offer("Connect on another device", connect_url);
	}
	if (record(item.state)) {
		for (const pending of [item.state.preparation, item.state.authorization]) {
			if (record(pending) && pending.status === "awaiting_approval" && !links.length)
				offer("Review payment", pending.approval_url);
		}
	}
	return links;
}

export function vaultReply(value: unknown) {
	const reply = JSON.stringify(value ?? null, (key, field) => {
		if (["access_request_reference", "capture_token", "action_url", "approval_url"].includes(key)) return undefined;
		if (record(field) && (key === "action" || field.type === "link_balance_setup")) {
			const { url: _url, connect_url: _connect, ...rest } = field;
			return rest;
		}
		return field;
	});
	return { reply, links: approvalLinks(value) };
}

type Pending = { id: string; links: ApprovalLinks; method?: string; balance: boolean };

// A wallet read omits the enrollment link even when the cardholder still needs it.
function keepOnRead(previous: Pending, value: unknown) {
	if (previous.balance) return true;
	if (!previous.method) return false;
	const expanded = record(value) ? value.expanded : undefined;
	if (!record(expanded) || !Array.isArray(expanded.payment_methods)) return true;
	return expanded.payment_methods.some((m) => m.id === previous.method && m.status === "pending_enrollment");
}

export class VaultApprovals {
	private pending = new Map<string, Pending>();

	get(id: string) {
		for (const grant of this.pending.values()) if (grant.id === id) return grant.links;
		return null;
	}

	update(call: KernelCall, value: unknown, created: boolean): { reply: string; approval?: string; changed?: boolean } {
		const { reply, links } = vaultReply(value);
		const { name, args } = call;
		if (!("vault_id" in args && "key" in args) || name === "vault_item_events") return { reply };
		const key = JSON.stringify([args.vault_id, args.key]);
		const previous = this.pending.get(key);
		const operation = name === "invoke_vault_operation" ? args.operation.type : undefined;
		if (previous && name === "get_vault_item" && keepOnRead(previous, value)) return { reply };
		if (previous && previous.links[0].url === links[0]?.url) return { reply };
		if (links.length && (created || (operation && handoffs.has(operation)))) {
			const approval = randomUUID();
			const method = record(value) && record(value.payment_method) ? value.payment_method.id : undefined;
			this.pending.set(key, {
				id: approval,
				links,
				method: typeof method === "string" ? method : undefined,
				balance: operation === "link_balance_setup",
			});
			return { reply, approval, changed: true };
		}
		if (
			name === "get_vault_item" ||
			name === "delete_vault_item" ||
			operation === "1pw_access_request_status" ||
			operation === "authorize"
		)
			return { reply, changed: this.pending.delete(key) };
		return { reply };
	}
}
