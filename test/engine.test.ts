import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { BrowserEngine, localBrowser } from "../engine.ts";
import type { BrowserState, Command, Scope } from "../protocol.ts";

async function fixture(t: TestContext, idle?: number) {
	const root = await mkdtemp(join(tmpdir(), "pi-roam-browser-"));
	const folder = join(root, "project");
	await mkdir(folder);
	const engine = new BrowserEngine(localBrowser(join(root, "profiles"), chromium), idle);
	const server = createServer((req, res) => {
		if (req.url === "/file") {
			res.writeHead(200, { "content-disposition": "attachment; filename=demo.txt" });
			res.end("from Chromium");
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<!doctype html><title>Browser test</title>
			<style>body{height:2500px}#button{display:block;color:rgb(10,20,30);width:100px;height:40px}</style>
			<button id="button" onclick="this.textContent='Done'">Start</button>
			<input id="text"><input type="file" id="file"><a href="/file" download>Download</a>
			<script>console.log('loaded')</script>`);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(async () => {
		await engine.close();
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	const address = server.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}/`;
	const scope = { folder, conversation: "main", project: "project", agent: true };
	const run = (command: Command, override?: Partial<Scope>) => engine.run({ ...scope, ...override }, command);
	const human = (command: Command) => run(command, { agent: false });
	const state = async (since?: number) => (await human({ action: "state", since })).state!;
	const evaluate = async (script: string) => (await run({ action: "evaluate", script })).result;
	return { url, run, human, evaluate, state, engine, folder, root };
}

const format = (frame: Uint8Array) => (frame[0] === 0xff ? "jpeg" : "webp");

async function until(state: () => Promise<BrowserState>, matches: (snapshot: BrowserState) => boolean) {
	const deadline = Date.now() + 5000;
	do {
		const snapshot = await state();
		if (matches(snapshot)) return snapshot;
		await delay(30);
	} while (Date.now() < deadline);
	assert.fail("Timed out waiting for browser state");
}

test("pane measurements resize automatic tabs without pausing or replacing an agent's viewport", async (t) => {
	const { human, run, evaluate } = await fixture(t);
	const pane = { width: 509, height: 714 };
	const first = (await human({ action: "state", pane })).state!;
	assert.equal(first.control, "idle");
	assert.deepEqual(await evaluate("[innerWidth, innerHeight]"), [509, 714]);
	await run({ action: "resize", width: 375, height: 720 });
	const fixed = (await human({ action: "state", pane })).state!;
	assert.equal(fixed.fitPane, false);
	assert.deepEqual(await evaluate("[innerWidth, innerHeight]"), [375, 720]);
	await run({ action: "new" });
	assert.deepEqual((await human({ action: "state", pane })).state!.viewport, pane);
	await run({ action: "switch", tab: first.active });
	assert.equal((await human({ action: "state", pane })).state!.fitPane, false);
});

test("Chromium renders revisioned frames, accepts input and captures matching DOM, style and region data", async (t) => {
	const { url, run, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	const initial = await until(state, (s) => !!s.frame);
	assert.equal(format(initial.frame!), "webp");
	assert.equal(initial.tabs[0].title, "Browser test");
	const after = await state(initial.revision);
	assert.equal(Boolean(after.frame), after.revision !== initial.revision);
	assert.match(String((await run({ action: "read" })).result), /Start/);
	await run({ action: "mouse", event: "click", x: 20, y: 20 });
	assert.equal(await evaluate("document.querySelector('#button').textContent"), "Done");
	await run({ action: "fill", selector: "#text", text: "abc" });
	await run({ action: "key", key: "ArrowLeft" });
	await run({ action: "type", text: "!" });
	assert.equal(await evaluate("document.querySelector('#text').value"), "ab!c");
	await run({ action: "resize", width: 375, height: 720 });
	assert.deepEqual(await evaluate("Promise.resolve([innerWidth,innerHeight])"), [375, 720]);
	await run({ action: "scroll", dx: 0, dy: 200 });
	await until(state, (s) => s.revision > initial.revision && s.scroll?.y === 200);
	await evaluate("scrollTo(0,0)");
	await until(state, (s) => s.scroll?.y === 0);
	assert.match((await run({ action: "screenshot" })).screenshot!, /^\/9j\//);
	const { annotation } = await human({ action: "annotate", x: 20, y: 20 });
	assert.match(annotation!.element!, /#button/);
	assert.equal(annotation!.styles!.color, "rgb(10, 20, 30)");
	assert.equal(annotation!.region.width, 100);
	assert.deepEqual(annotation!.viewport, { width: 375, height: 720 });
	assert.match(annotation!.screenshot, /^\/9j\//);
	const region = { x: 11, y: 15, width: 104, height: 67 };
	assert.deepEqual((await human({ action: "annotate", ...region })).annotation!.region, region);
});

test("project authentication persists, tabs are conversation-scoped and other profiles stay isolated", async (t) => {
	const { url, engine, state, run, evaluate } = await fixture(t);
	await run({ action: "new", url });
	const first = await state();
	assert.equal(first.tabs.length, 1);
	await evaluate('document.cookie="test=one; max-age=600"');
	await run({ action: "new", url: `${url}two` });
	assert.equal((await state()).tabs.length, 2);
	await run({ action: "switch", tab: first.active });
	assert.equal(await evaluate("location.href"), url);
	const other = { conversation: "other" };
	await run({ action: "navigate", url }, other);
	await assert.rejects(run({ action: "switch", tab: first.active }, other), /not found/);
	assert.equal((await run({ action: "evaluate", script: "document.cookie" }, other)).result, "test=one");
	await run({ action: "close", tab: first.active });
	assert.equal(await evaluate("location.pathname"), "/two");
	await engine.close();
	await run({ action: "navigate", url });
	assert.equal(await evaluate("document.cookie"), "test=one");
	const different = { project: "other" };
	await run({ action: "navigate", url }, different);
	assert.equal((await run({ action: "evaluate", script: "document.cookie" }, different)).result, "");
	await assert.rejects(run({ action: "navigate", url: "file:///etc/hosts" }), /HTTP/);
});

test("the owner and an agent use one page at the same time", async (t) => {
	const { url, run, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	const pending = run({ action: "evaluate", script: "new Promise(done => setTimeout(() => done('kept'), 400))" });
	await until(state, (s) => s.control === "agent");
	await human({ action: "mouse", event: "click", x: 20, y: 20 });
	assert.equal((await pending).result, "kept");
	assert.equal((await state()).control, "idle");
	assert.equal(await evaluate("document.querySelector('#button').textContent"), "Done");
});

test("a pane's requests each get the next frame, even while the page is busy, or an answer without one", async (t) => {
	const { url, run, human } = await fixture(t);
	await run({ action: "navigate", url });
	const watch = async (viewer: string, since?: number) => (await human({ action: "state", viewer, since })).state!;
	let shown = await watch("a");
	while (!shown.frame) shown = await watch("a");
	// Until the page is still, then nobody waits for good.
	for (let next = shown; next.frame; next = await watch("a", shown.revision)) shown = next;
	assert.ok((await watch("b")).frame, "another pane has its own turn");
	const waiting = Promise.all([1, 2, 3].map(() => watch("a", shown.revision)));
	await human({
		action: "evaluate",
		script:
			"for (let i = 1; i < 6; i++) setTimeout(() => (document.body.style.background = 'hsl(' + i * 50 + ' 80% 50%)'), i * 45)",
	});
	const frames = (await waiting).filter((state) => state.frame).map((state) => state.revision);
	assert.ok(frames.length > 1, "a later request gets a later frame");
	assert.equal(new Set(frames).size, frames.length);
	const busy = human({
		action: "evaluate",
		script: "(() => { const end = Date.now() + 1500; while (Date.now() < end); })()",
	});
	const asked = performance.now();
	await watch("a", shown.revision);
	assert.ok(performance.now() - asked < 1000, "the page's own work holds no answer up");
	await busy;
});

test("a moving page streams as JPEG and is sent sharp once it is still, then nothing more", async (t) => {
	const { url, run, human } = await fixture(t);
	await run({ action: "navigate", url });
	const watch = async () => (await human({ action: "state", viewer: "a", since: 1 })).state!;
	const settled = async () => {
		const seen: string[] = [];
		for (let quiet = 0; quiet < 4; ) {
			const { frame } = await watch();
			if (frame) seen.push(format(frame));
			quiet = frame ? 0 : quiet + 1;
		}
		return seen;
	};
	await settled();
	await human({
		action: "evaluate",
		script:
			"for (let i = 1; i < 12; i++) setTimeout(() => (document.body.style.background = 'hsl(' + i * 30 + ' 80% 50%)'), i * 40)",
	});
	const moved = await settled();
	assert.ok(moved.filter((kind) => kind === "jpeg").length > 3, moved.join());
	assert.equal(moved.at(-1), "webp");
	assert.deepEqual(await settled(), []);
	// One change alone comes sharp at once.
	await human({ action: "evaluate", script: "document.querySelector('#button').textContent = 'Changed'" });
	assert.equal((await settled()).at(-1), "webp");
});

test("a pause blocks all project agents, interrupts pending actions and discards private diagnostics on resume", async (t) => {
	const { url, run, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	const pending = assert.rejects(run({ action: "click", selector: "#missing" }), /paused/);
	await until(state, (s) => s.control === "agent");
	await human({ action: "pause" });
	await pending;
	assert.equal((await state()).control, "paused");
	await assert.rejects(run({ action: "resume" }), /people/);
	await assert.rejects(run({ action: "screenshot" }), /paused/);
	await assert.rejects(run({ action: "read" }, { conversation: "other" }), /paused/);
	await human({ action: "evaluate", script: `console.error('private'); fetch('/private').then(r=>r.text())` });
	for (const panel of ["console", "errors", "network"] as const) {
		assert.match(String((await human({ action: "diagnostics", panel })).result), /private/);
	}
	await human({ action: "resume" });
	assert.equal((await state()).control, "idle");
	for (const panel of ["console", "errors", "network"] as const) {
		assert.doesNotMatch(String((await run({ action: "diagnostics", panel })).result), /private/);
	}
	assert.match(String((await run({ action: "diagnostics", panel: "network" })).result), /GET 200 document/);
	assert.match(String((await run({ action: "diagnostics", panel: "console" })).result), /loaded/);
	assert.equal(await evaluate("performance.getEntriesByType('resource').some(r=>r.name.endsWith('private'))"), false);
});

test("uploads and downloads are regular project files only, with no overwrite or symlink escape", async (t) => {
	const { url, root, folder, run, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	await writeFile(join(folder, "in.txt"), "from project");
	await writeFile(join(root, "out.txt"), "outside");
	await symlink(root, join(folder, "link"), "junction");
	const upload = (path: string) => run({ action: "upload", selector: "#file", path });
	const download = (path: string) => run({ action: "download", selector: "a", path });
	await assert.rejects(upload("link/out.txt"), /inside the project/);
	await assert.rejects(download("../bad.txt"), /inside the project/);
	await assert.rejects(download("link/bad.txt"), /inside the project/);
	await upload("in.txt");
	assert.equal(await evaluate("document.querySelector('#file').files[0].text()"), "from project");
	await download("out.txt");
	assert.equal(await readFile(join(folder, "out.txt"), "utf8"), "from Chromium");
	await assert.rejects(download("in.txt"), /EEXIST/);
	assert.equal(await readFile(join(folder, "in.txt"), "utf8"), "from project");
});

test("pane polling does not keep an idle profile alive or end a pause", async (t) => {
	const { url, state, human, run } = await fixture(t, 2000);
	await human({ action: "navigate", url });
	await human({ action: "pause" });
	assert.equal((await state()).tabs.length, 1);
	const closed = await until(state, (s) => s.tabs.length === 0);
	assert.equal(closed.control, "paused");
	await assert.rejects(run({ action: "new" }), /paused/);
	await human({ action: "resume" });
	await run({ action: "new" });
	assert.equal((await state()).tabs.length, 1);
});
