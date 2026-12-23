import {
	type Ctx,
	forbidden,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	type ShareRow,
	until,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, SessionAccess, type Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";
import type { Access } from "./protocol.ts";

function denied() {
	return forbidden("Browser requires permission to message this session and a working folder on This device.", {
		message: messages.message("denied"),
	});
}

/**
 * Resolve every command from the live session, never from browser or tool arguments. Whoever may message the session's
 * agent may use its browser: the agent does there what they ask, so keeping them from the pane would protect nothing.
 */
export async function browserScope(
	things: Reference<typeof Things>,
	session: SessionId,
	conversation: ConversationKey,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<Access> {
	const principal = ctx.principal;
	if (!principal || principal.kind === "server") throw denied();
	if (principal.kind === "worker" && principal.session !== session) throw denied();
	const owner = await things.owner({}, ctx);

	const caller = callerKey(principal);
	const access = await ctx.get(SessionAccess, { session, callerKey: caller });
	const answer = await until(access.answer, (value) => value !== undefined, ctx);
	if (!answer?.ticks.includes(principal.kind === "person" ? "send" : "read")) throw denied();

	const place = await ctx.get(Workspace, { workspace: session });
	const info = place.info.value;
	if (!info.present || !info.parent) throw denied();
	const parent = await ctx.get(WorkspaceKindOf, { workspace: info.parent });
	if (parent.kind.value === null) throw denied();

	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: answer.agentThing });
	const main = agent.main.value;
	if (main === null) throw denied();
	if (conversation !== main) {
		const { rows } = await until(agent.subagents, (value) => value !== undefined, ctx);
		if (!rows.some((row) => row.conversation === conversation)) throw denied();
	}
	// Settings reflect a move immediately; the worker's most recent report may still name the old folder.
	const { rows } = await until(agent.settings, (value) => value !== undefined, ctx);
	const chosen = (key: ConversationKey) => rows.find((row) => row.conversation === key)?.location;
	const own = chosen(conversation);
	const primary = chosen(main);
	const location = own !== undefined ? own : primary !== undefined ? primary : agent.location.value;
	if (!location) throw denied();
	const machine = await things.answerOf({ workspace: session, thing: location.machine, callerKey: caller }, ctx);
	if (machine?.kind !== ThisDevice.name || !machine.ticks.includes(principal.kind === "worker" ? "work" : "read")) {
		throw denied();
	}
	ctx.abortSignal?.throwIfAborted();
	return {
		main: conversation === main,
		project: parent.kind.value === Project.name ? info.parent : session,
		conversation: `${session}:${conversation}`,
		folder: location.folder,
		agent: principal.kind === "worker",
		files: principal.kind === "worker" || machine.ticks.includes("use"),
		install: principal.kind === "person" && principal.person === owner,
	};
}

// The Private switch only stops inherited grants. Direct grants, groups and admins can still have access.
export function soleOwner(session: SessionId, workspace: readonly ShareRow[], agent: readonly ShareRow[]) {
	const owner = workspace.find((row) => row.owner)?.party;
	if (owner?.kind !== "person") return null;
	for (const rows of [workspace, agent]) {
		let found = false;
		for (const { party, owner: isOwner } of rows) {
			if (party.kind === "agent" && party.session === session) continue;
			if (party.kind !== "person" || !isOwner || party.person !== owner.person) return null;
			found = true;
		}
		if (!found) return null;
	}
	return owner.person;
}
