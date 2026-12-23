import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import type { Kernel } from "@onkernel/sdk";
import { type ApprovalLinks, approvalPrefix } from "./contract.ts";
import { type KernelCall, type KernelTool, specs } from "./kernel-tools.ts";

export function checkedCall(name: KernelTool, args: unknown): KernelCall {
	if (checkValue(specs[name][1], args) !== undefined) throw invalid("args", "Invalid Kernel parameters.");
	return { name, args } as KernelCall;
}

function itemPath({ vault_id, key }: { vault_id: string; key: string }) {
	if ([vault_id, key].some((part) => part === "." || part === "..")) throw invalid("args", "Invalid vault item path.");
	return `/vaults/${encodeURIComponent(vault_id)}/items/${encodeURIComponent(key)}`;
}

type Target = { id: string; vaults: string[]; tasks: Set<string> };

export async function execute(api: Kernel, target: Target, call: KernelCall, signal: AbortSignal) {
	const { vaults, tasks } = target;
	const { name, args } = call;
	if ("vault_id" in args && !vaults.includes(args.vault_id))
		throw invalid("args", "Vault not attached to this browser.");
	if ("task_id" in args && !tasks.has(args.task_id)) throw invalid("args", "Task not created in this session.");
	if (name === "put_vault_item") {
		const { data, response } = await api
			.put(itemPath(args), { body: { type: args.type, spec: args.spec }, signal })
			.withResponse();
		// A matching PUT returns the existing item (200), including any old pending request.
		return { value: data, created: response.status === 201 };
	}
	return { value: await request(api, target, call, signal), created: false };
}

async function request(
	api: Kernel,
	{ id, vaults, tasks }: Target,
	call: Exclude<KernelCall, { name: "put_vault_item" }>,
	signal: AbortSignal,
) {
	const { name, args } = call;
	const items = api.vaults.items;
	const options = { signal };
	switch (name) {
		case "open":
			throw invalid("args", "Browser already open.");
		case "repl":
			return api.browsers.repl(id, args, options);
		case "list_vaults":
			return Promise.all(vaults.map((vault) => api.vaults.retrieve(vault, options)));
		case "delete_vault":
			return api.vaults.delete(args.vault_id, options);
		case "vault_encryption_key":
			return api.vaults.retrieveEncryptionKey(args.vault_id, { alg: args.alg }, options);
		case "list_vault_items":
			return items.list(args.vault_id, options);
		case "get_vault_item":
			return items.retrieve(args.key, { id_or_name: args.vault_id, wait: args.wait, expand: args.expand }, options);
		case "vault_item_events":
			return items.events(
				args.key,
				{ id_or_name: args.vault_id, wait: args.wait, after: args.after, include_deleted: args.include_deleted },
				options,
			);
		case "delete_vault_item":
			return items.delete(args.key, { id_or_name: args.vault_id }, options);
		// The API validates provider-specific payloads; keep the entire discriminated union open to new providers.
		case "update_vault_item":
			return api.patch(itemPath(args), { body: args.body, signal });
		case "invoke_vault_operation": {
			const operation: Record<string, unknown> = { ...args.operation };
			if (
				"browser_id" in operation ||
				(operation.type === "authorize" && "page_url" in operation) ||
				["fill", "arm_passkey", "register_passkey", "disarm_passkey", "1pw_fill", "webmcp_invoke"].includes(
					args.operation.type,
				)
			)
				operation.browser_id = id;
			if (operation.checkout && typeof operation.checkout === "object")
				operation.checkout = { ...operation.checkout, browser_id: id };
			return api.post(`${itemPath(args)}/operations`, { body: operation, signal });
		}
		case "create_task": {
			const task = await api.tasks.create({ ...args, session_ids: [id] }, options);
			tasks.add(task.id);
			return task;
		}
		case "get_task":
			return api.tasks.retrieve(args.task_id, options);
		case "link_browser":
			return api.tasks.linkBrowsers(args.task_id, { session_ids: [id] }, options);
		case "list_report_types":
			return (await api.reportTypes.list(args, options)).items;
		case "get_report_type":
			return args.version
				? api.reportTypes.versions.retrieve(args.version, { type: args.type }, options)
				: api.reportTypes.retrieve(args.type, options);
		case "list_reports":
			return (await api.reports.list(args, options)).items;
		case "submit_report":
			return api.reports.create({ ...args, session_id: id }, options);
	}
}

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

// authorize also polls an existing spend. Remember item IDs, not their private URLs.
export function observeSpends(value: unknown, pending: Set<string>) {
	let alreadyPending = false;
	for (const item of Array.isArray(value) ? value : [value]) {
		if (!record(item) || typeof item.id !== "string") continue;
		if (record(item.action) && item.action.name === "spend_approval") {
			alreadyPending = item === value && pending.has(item.id);
			pending.add(item.id);
		} else pending.delete(item.id);
	}
	return alreadyPending;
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
