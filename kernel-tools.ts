import { arr, bool, int, map, obj, oneOf, opt, type Static, str, unknown } from "@earendil-works/pi-roam/v1";
import { descriptions } from "./kernel-descriptions.ts";

const vault = { vault_id: str({ min: 1 }) };
const item = { ...vault, key: str({ min: 1, max: 255 }) };
const task = { task_id: str({ min: 1 }) };
const page = { limit: opt(int()), offset: opt(int()) };
const wait = opt(int());
const body = map(unknown());

export const specs = {
	open: [descriptions.postBrowsers, obj({})],
	repl: [
		descriptions.executeBrowserRepl,
		obj({ code: str(), reset: opt(bool()), timeout_sec: opt(int({ min: 1, max: 150 })) }),
	],
	list_vaults: [descriptions.getVaults, obj({})],
	vault_encryption_key: [
		descriptions.getVaultEncryptionKey,
		obj({ ...vault, alg: opt(oneOf("ECDH-ES", "RSA-OAEP-256", "HPKE-ML-KEM-768")) }),
	],
	list_vault_items: [descriptions.getVaultItems, obj(vault)],
	get_vault_item: [
		descriptions.getVaultItem,
		obj({ ...item, wait, expand: opt(arr(oneOf("payment_methods", "link_user_info", "link_shipping_addresses"))) }),
	],
	put_vault_item: [
		descriptions.putVaultItem,
		obj({
			...item,
			type: oneOf("wallet", "card", "payment_request", "credential", "credential_account"),
			spec: body,
		}),
	],
	update_vault_item: [descriptions.patchVaultItem, obj({ ...item, body })],
	invoke_vault_operation: [
		descriptions.postVaultItemOperation,
		obj({ ...item, operation: obj({ type: str() }, { open: true }) }),
	],
	vault_item_events: [
		descriptions.getVaultItemEvents,
		obj({ ...item, after: opt(str()), wait, include_deleted: opt(bool()) }),
	],
	delete_vault_item: [descriptions.deleteVaultItem, obj(item)],
	delete_vault: [descriptions.deleteVaultByIdOrName, obj(vault)],
	create_task: [
		descriptions.postTasks,
		obj({
			description: str({ min: 1, max: 4096 }),
			target_website: opt(str({ min: 1, max: 253 })),
			metadata: opt(map(str())),
		}),
	],
	get_task: [descriptions.getTasksById, obj(task)],
	link_browser: [descriptions.linkTaskBrowsers, obj(task)],
	list_report_types: [descriptions.getReportTypes, obj({ ...task, query: opt(str()), ...page })],
	get_report_type: [descriptions.getReportTypesByType, obj({ type: str(), version: opt(int()) })],
	list_reports: [descriptions.getReports, obj({ ...task, type: opt(str()), ...page })],
	submit_report: [
		descriptions.postReports,
		obj({ ...task, type: str(), data: body, schema_version: opt(int()), occurred_at: opt(str()) }),
	],
} as const;
export type KernelTool = keyof typeof specs;
export const KERNEL_SWITCHES = Object.keys(specs) as [KernelTool, ...KernelTool[]];
export type KernelCall = { [K in KernelTool]: { name: K; args: Static<(typeof specs)[K][1]> } }[KernelTool];
