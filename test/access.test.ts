import assert from "node:assert/strict";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerKey, makeWorkspace, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, person, ROOT_CONVERSATION, testServer } from "@earendil-works/pi-roam/v1/testing";
import { browserScope } from "../access.ts";
import { localServer } from "./plugin-root.ts";

it("lets in the session's own agent and whoever may message it, and checks that on each call", async (t) => {
	const server = await testServer(localServer, context);
	t.after(() => server.close(context));
	const user = await owner(server, context);
	const by = { kind: "person", person: user.person } as const;
	const things = await server.host.get(Things, {}, context);
	t.after(() => things.release());
	const pi = await things.pi({}, context);
	const project = await makeWorkspace(
		things,
		Project,
		{
			workspace: pi,
			name: "Web",
			input: { folder: server.home },
			by,
		},
		context,
	);
	async function createSession(workspace: WorkspaceId, shared: boolean) {
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: "Test",
				input: { shared },
				by,
			},
			context,
		);
		return sessionOf(made.workspace);
	}
	const session = await createSession(project.workspace, true);
	const worker = { kind: "worker", session } as const;
	const scope = (principal: PiRoamPrincipal, at: SessionId = session, conversation = ROOT_CONVERSATION) =>
		server.host.root((ctx) => browserScope(things, at, conversation, ctx), context, { principal });
	const expected = {
		main: true,
		project: project.workspace,
		folder: server.home,
		conversation: `${session}:${ROOT_CONVERSATION}`,
		agent: false,
		files: true,
		install: true,
	};
	const agentAccess = { ...expected, agent: true, install: false };
	assert.deepEqual(await scope(user), expected);
	assert.deepEqual(await scope(worker), agentAccess);
	const denied = /permission to message/;
	const sub = ids.conversation("2");
	await assert.rejects(scope(user, session, sub), denied);
	const agentThing = await server.host.root(
		async (ctx) => {
			const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(worker) });
			const thing = access.answer.value?.agentThing;
			assert.ok(thing);
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
			await withTicks(agent, "spawn")!.addAgent({ conversation: sub, name: "Reviewer" }, ctx);
			return thing;
		},
		context,
		{ principal: worker },
	);
	assert.deepEqual(await scope(worker, session, sub), {
		...agentAccess,
		main: false,
		conversation: `${session}:${sub}`,
	});
	await server.host.root(
		async (ctx) => {
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: agentThing });
			await withTicks(agent, "archive")!.archiveAgent({ conversation: sub, archived: true }, ctx);
		},
		context,
		{ principal: user },
	);
	await assert.rejects(scope(worker, session, sub), denied);
	assert.deepEqual(await scope(worker), agentAccess);
	await assert.rejects(scope({ kind: "server" }), denied);
	const other = await createSession(pi, false);
	assert.equal((await scope(user, other)).project, other);
	await assert.rejects(scope(worker, other), denied);

	const add = (name: string, role: "viewer" | "participant" | "editor") =>
		person(server, { name, in: [session], role }, context);
	await assert.rejects(scope(await add("Viewer", "viewer")), denied);
	const participant = await add("Participant", "participant");
	assert.deepEqual(await scope(participant), { ...expected, files: false, install: false });
	assert.deepEqual(await scope(await add("Editor", "editor")), { ...expected, install: false });
	// Company changes nothing for those already here, and opens no other session.
	assert.deepEqual(await scope(user), expected);
	assert.deepEqual(await scope(worker), agentAccess);
	await assert.rejects(scope(participant, other), denied);
});
