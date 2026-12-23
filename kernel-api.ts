import { checkValue, invalid } from "@earendil-works/pi-roam/v1";
import type { Kernel } from "@onkernel/sdk";
import { approvalPrefix } from "./contract.ts";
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
	const { id, vaults, tasks } = target;
	const { name, args } = call;
	if ("vault_id" in args && !vaults.includes(args.vault_id))
		throw invalid("args", "Vault not attached to this browser.");
	if ("task_id" in args && !tasks.has(args.task_id)) throw invalid("args", "Task not created in this session.");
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
		case "put_vault_item":
			return api.put(itemPath(args), { body: { type: args.type, spec: args.spec }, signal });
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

// Neither the native URL nor the equivalent access_request_reference belongs in a tool result.
export function vaultReply(value: unknown, offer: (label: string, url: string) => void) {
	let reference: string | undefined;
	const reply = JSON.stringify(value ?? null, (key, field) => {
		if ((key === "approval_url" || key === "action_url") && typeof field === "string") {
			if (field.startsWith("https://")) offer("approval", field);
			return undefined;
		}
		if (field && typeof field === "object" && (key === "action" || field.type === "link_balance_setup")) {
			if (field.name === "1password_access_approval") {
				if (typeof field.url === "string" && field.url.startsWith(approvalPrefix)) {
					const ref = field.url.slice(approvalPrefix.length);
					if (/^[a-zA-Z0-9_-]+$/.test(ref) && ref.length <= 65536) reference = ref;
				}
				return { name: field.name, instructions: field.instructions };
			}
			const { url, connect_url, ...rest } = field;
			for (const link of [url, connect_url])
				if (typeof link === "string" && link.startsWith("https://")) offer(field.name ?? field.type, link);
			return rest;
		}
		return field;
	});
	return { reply, reference };
}
