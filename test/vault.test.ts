import assert from "node:assert/strict";
import { test } from "node:test";
import { VaultApprovals, vaultReply } from "../vault.ts";

test("1Password approvals stay out of the browser pane and agent output, including on list and poll", () => {
	const reference = "test_approval-123";
	const action = {
		name: "1password_access_approval",
		url: `onepassword://grant-brokered-access?access_request_reference=${reference}`,
		access_request_reference: reference,
		instructions: "Poll for the decision.",
	};
	for (const value of [{ action }, [{ action }]]) {
		const result = vaultReply(value);
		assert.equal(result.links.length, Array.isArray(value) ? 0 : 1);
		assert.doesNotMatch(result.reply, /test_approval|onepassword:|access_request_reference/);
		assert.match(result.reply, /Poll for the decision/);
	}
});

test("vault replies redact hosted actions without promoting unrelated items", () => {
	const url = "https://example.org/private";
	const action = { name: "spend_approval", url };
	for (const value of [
		[{ action }],
		{ expanded: { payment_methods: [{ action }] } },
		{ action: { name: "card_ingest", url } },
		{ action_url: url },
	]) {
		const { links, reply } = vaultReply(value);
		assert.deepEqual(links, []);
		assert.doesNotMatch(reply, /private/);
	}
	for (const value of [
		{ action },
		{ action: { name: "collect", url } },
		{ type: "link_balance_setup", url },
		{ state: { preparation: { status: "awaiting_approval", approval_url: url } } },
		{
			type: "add_payment_method",
			payment_method: { action: { name: "card_enrollment", url, capture_token: "private" } },
		},
	]) {
		const { links, reply } = vaultReply(value);
		assert.equal(links.length, 1);
		assert.equal(links[0].url, url);
		assert.doesNotMatch(reply, /private/);
	}
});

const wallet = { vault_id: "vault", key: "wallet" };
const read = { name: "get_vault_item", args: wallet } as const;
function operation(type: string) {
	return { name: "invoke_vault_operation", args: { ...wallet, operation: { type } } } as const;
}

test("polling a wallet keeps its pending enrollment until that payment method settles", () => {
	const approvals = new VaultApprovals();
	const method = {
		id: "card",
		status: "pending_enrollment",
		action: { name: "card_enrollment", url: "https://example.org/enroll" },
	};
	const { approval } = approvals.update(
		operation("add_payment_method"),
		{ type: "add_payment_method", payment_method: method },
		false,
	);
	assert(approval);
	approvals.update(read, { type: "wallet" }, false);
	assert(approvals.get(approval));
	const expanded = { payment_methods: [method] };
	assert.equal(approvals.update(read, { expanded }, false).approval, undefined);
	assert.equal(approvals.get(approval)?.[0].url, method.action.url);
	method.status = "active";
	approvals.update(read, { expanded }, false);
	assert.equal(approvals.get(approval), null);
});

test("balance setup survives wallet reads and disappears on deletion", () => {
	const approvals = new VaultApprovals();
	const type = "link_balance_setup";
	const { approval } = approvals.update(operation(type), { type, url: "https://example.org/setup" }, false);
	assert(approval);
	approvals.update(read, { expanded: { payment_methods: [] } }, false);
	assert(approvals.get(approval));
	approvals.update({ name: "delete_vault_item", args: wallet }, null, false);
	assert.equal(approvals.get(approval), null);
});
