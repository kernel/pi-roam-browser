import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type PageStandIns, pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { fireEvent, waitFor } from "@testing-library/dom";
import { BrowserSettings } from "../browser-settings.tsx";
import { BrowserPane } from "../pane.tsx";
import type { Annotation, BrowserState, Command, Reply } from "../protocol.ts";
import type { Config, Settings } from "../settings.ts";

let page: PageStandIns;
beforeEach(async () => {
	page = await pageStandIns({}, context);
});
afterEach(async () => {
	await page.close(context);
	assert.deepEqual(page.errors, []);
});

const viewport = { width: 800, height: 400 };
const url = "http://localhost:3000/";
const initial: BrowserState = {
	tabs: [{ id: "1", title: "Example", url }],
	active: "1",
	fitPane: true,
	viewport,
	control: "agent",
	frame: new Uint8Array([0xff, 0xd8]),
	revision: 7,
};

async function render() {
	const commands: Command[] = [];
	const batches: { notes: Annotation[]; message: string }[] = [];
	const state = { ...initial };
	async function run(command: Command): Promise<Reply> {
		if (command.action === "state")
			return { state: { ...state, frame: command.since === state.revision ? undefined : state.frame } };
		commands.push(command);
		switch (command.action) {
			case "pause":
				state.control = "paused";
				break;
			case "resume":
				state.control = "idle";
				break;
			case "resize":
				state.fitPane = false;
				state.viewport = { width: command.width, height: command.height };
				break;
			case "diagnostics":
				return { result: [`entry: ${command.panel}`] };
			case "inspect":
				return { result: "<h1>Title</h1>" };
			case "annotate": {
				const { x, y, width = 10, height = 10 } = command;
				return { annotation: { url, viewport, screenshot: "AAAA", comment: "", region: { x, y, width, height } } };
			}
		}
		return {};
	}
	page.render(
		<BrowserPane
			run={run}
			send={async (notes, message) => {
				batches.push({ notes, message });
			}}
		/>,
	);
	const surface = await page.screen.findByRole("application");
	surface.getBoundingClientRect = () => new DOMRect(10, 20, 400, 200);
	function select(x: number, y: number, x2 = x, y2 = y) {
		fireEvent.pointerDown(surface, { clientX: x, clientY: y });
		fireEvent.pointerUp(surface, { clientX: x2, clientY: y2 });
	}
	return { commands, batches, surface, select, state };
}

async function click(name: string) {
	await page.user.click(await page.screen.findByRole("button", { name }));
}

it("leaves Pi's hover alone while it acts; forwards scaled clicks, text, keys and scroll without pausing it", async () => {
	const { commands, surface, select, state } = await render();
	fireEvent.pointerMove(surface, { clientX: 30, clientY: 40 });
	await page.screen.findByText("Pi is using this browser");
	assert.equal(commands.length, 0);
	select(50, 90);
	state.control = "idle";
	await page.screen.findByText("You and Pi share this browser");
	assert.match(page.screen.getByAltText("Browser page").getAttribute("src")!, /^blob:/);
	fireEvent.pointerMove(surface, { clientX: 75, clientY: 87 });
	fireEvent.pointerMove(surface, { clientX: 78, clientY: 89 });
	fireEvent.keyDown(surface, { key: "x" });
	fireEvent.keyDown(surface, { key: "Enter" });
	fireEvent.wheel(surface, { clientX: 60, clientY: 120, deltaY: 40 });
	await click("Pause Pi");
	await page.screen.findByText("Pi is paused");
	await click("Resume");
	await page.screen.findByText("You and Pi share this browser");
	assert.deepEqual(commands, [
		{ action: "mouse", event: "down", x: 80, y: 140, button: "left" },
		{ action: "mouse", event: "up", x: 80, y: 140, button: "left" },
		{ action: "mouse", event: "move", x: 136, y: 138, button: "left" },
		{ action: "type", text: "x" },
		{ action: "key", key: "Enter" },
		{ action: "scroll", x: 100, y: 200, dx: 0, dy: 40 },
		{ action: "pause" },
		{ action: "resume" },
	]);
});

/** Touches the page as fingers do. The stage takes them, so its size and the page's are what jsdom lacks. */
async function fingers(surface: HTMLElement) {
	// A finger never lands before the page's effects ran.
	await new Promise((resolve) => setTimeout(resolve, 20));
	const screen = surface.parentElement!;
	const stage = screen.parentElement!;
	const size = (element: HTMLElement, names: string[]) => {
		Object.defineProperty(element, names[0], { value: 400 });
		Object.defineProperty(element, names[1], { value: 200 });
	};
	size(surface, ["offsetWidth", "offsetHeight"]);
	size(stage, ["clientWidth", "clientHeight"]);
	stage.getBoundingClientRect = () => new DOMRect(10, 20, 400, 200);
	const touch = (id: number, x: number, y: number) => ({
		pointerId: id,
		pointerType: "touch",
		clientX: x,
		clientY: y,
	});
	return {
		screen,
		down: (id: number, x: number, y: number) => fireEvent.pointerDown(surface, touch(id, x, y)),
		move: (id: number, x: number, y: number) => fireEvent.pointerMove(surface, touch(id, x, y)),
		up: (id: number, x: number, y: number) => fireEvent.pointerUp(surface, touch(id, x, y)),
	};
}

it("a finger's tap clicks, its drag scrolls the page and never presses the mouse", async () => {
	const { commands, surface } = await render();
	const { down, move, up } = await fingers(surface);
	down(1, 50, 90);
	move(1, 53, 92);
	assert.equal(commands.length, 0);
	up(1, 53, 92);
	await waitFor(() => assert.equal(commands.length, 2));
	down(1, 110, 120);
	move(1, 110, 100);
	move(1, 110, 80);
	await new Promise((resolve) => setTimeout(resolve, 80));
	up(1, 110, 80);
	await click("Pause Pi");
	await page.screen.findByText("Pi is paused");
	await click("Resume");
	await page.screen.findByText("You and Pi share this browser");
	assert.deepEqual(commands, [
		{ action: "mouse", event: "down", x: 80, y: 140, button: "left" },
		{ action: "mouse", event: "up", x: 80, y: 140, button: "left" },
		{ action: "scroll", x: 200, y: 200, dx: -0, dy: 40 },
		{ action: "pause" },
		{ action: "resume" },
	]);
});

it("a flicked page coasts until a touch anywhere", async () => {
	const { commands, surface } = await render();
	const { down, move, up } = await fingers(surface);
	down(1, 110, 200);
	for (let y = 180; y >= 60; y -= 20) {
		move(1, 110, y);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	up(1, 110, 60);
	const lifted = commands.length;
	await waitFor(() => assert.ok(commands.length > lifted + 2));
	await click("Pause Pi");
	await page.screen.findByText("Pi is paused");
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(commands.at(-1)?.action, "pause");
});

it("a finger held still presses the mouse, so a drag from there selects or moves", async () => {
	const { commands, surface } = await render();
	const { down, move, up } = await fingers(surface);
	down(1, 50, 90);
	await waitFor(() => assert.ok(commands.some((c) => c.action === "mouse" && c.event === "down")));
	move(1, 110, 90);
	up(1, 110, 90);
	await waitFor(() =>
		assert.deepEqual(commands.at(-1), { action: "mouse", event: "up", x: 200, y: 140, button: "left" }),
	);
	assert.equal(
		commands.some((c) => c.action === "scroll"),
		false,
	);
});

it("two fingers zoom the pane alone, also while annotating", async () => {
	const { commands, surface } = await render();
	const { screen, down, move, up } = await fingers(surface);
	down(1, 160, 120);
	down(2, 260, 120);
	move(1, 110, 120);
	move(2, 310, 120);
	up(2, 310, 120);
	up(1, 110, 120);
	await waitFor(() => assert.match(screen.style.transform, /scale\(2\)/));
	assert.equal(commands.length, 0);
	await page.screen.findByText("Pi is using this browser");
	await click("Annotate");
	down(1, 110, 120);
	down(2, 310, 120);
	move(1, 185, 120);
	move(2, 235, 120);
	up(1, 185, 120);
	move(2, 300, 180);
	up(2, 300, 180);
	await waitFor(() => assert.equal(screen.style.transform, ""));
	assert.equal(
		commands.some((c) => c.action === "annotate"),
		false,
	);
});

it("stages, edits and removes notes, then sends one batch with the selected region and screenshot", async () => {
	const { select, batches, commands } = await render();
	await click("Annotate");
	select(30, 40);
	await page.user.type(await page.screen.findByLabelText("Comment"), "Remove this");
	await click("Save comment");
	select(100, 110, 40, 60);
	await page.user.type(await page.screen.findByLabelText("Comment"), "Update");
	await click("Save comment");
	await click("Delete comment 1");
	await click("Edit comment 1");
	await page.user.type(await page.screen.findByLabelText("Comment"), " colors");
	await click("Save comment");
	await page.user.type(await page.screen.findByLabelText("Message to Pi"), "Please fix");
	assert.equal(batches.length, 0);
	assert.deepEqual(
		commands.filter((c) => c.action === "annotate"),
		[
			{ action: "annotate", x: 40, y: 40 },
			{ action: "annotate", x: 60, y: 80, width: 120, height: 100 },
		],
	);
	await click("Send to Pi");
	assert.deepEqual(batches, [
		{
			notes: [
				{
					url,
					viewport,
					screenshot: "AAAA",
					comment: "Update colors",
					region: { x: 60, y: 80, width: 120, height: 100 },
				},
			],
			message: "Please fix",
		},
	]);
	assert.equal(
		commands.some((c) => c.action === "mouse" || c.action === "resume"),
		false,
	);
});

it("navigates local sites, rotates a mobile viewport and inspects without clicking", async () => {
	const { commands, select } = await render();
	const address = page.screen.getByLabelText("Address");
	await page.user.clear(address);
	await page.user.type(address, "localhost:4000/path{Enter}");
	await waitFor(() =>
		assert.ok(commands.some((c) => c.action === "navigate" && c.url === "http://localhost:4000/path")),
	);
	await click("Responsive mode");
	await click("Mobile");
	await page.screen.findByText("390 × 844");
	await click("Rotate");
	await page.screen.findByText("844 × 390");
	await click("Developer tools");
	await page.screen.findByText("entry: console");
	await click("Network");
	await page.screen.findByText("entry: network");
	await click("Elements");
	select(210, 120);
	await page.screen.findByText("<h1>Title</h1>");
	assert.deepEqual(commands.at(-1), { action: "inspect", x: 422, y: 195 });
});

it("keeps frames and diagnostics tied to their tab when switching", async () => {
	const { state, commands } = await render();
	await click("Developer tools");
	await page.screen.findByText("entry: console");
	state.tabs = [...state.tabs, { id: "2", title: "Other", url: "https://example.com" }];
	await click("Other");
	assert.deepEqual(commands.at(-1), { action: "switch", tab: "2" });
	state.active = "2";
	state.frame = undefined;
	await page.screen.findByText("Waiting for page…");
	assert.equal(page.screen.queryByText("entry: console"), null);
	assert.equal(page.screen.queryByAltText("Browser page"), null);
});

it("uses the project path and selector for upload and download", async () => {
	const { commands } = await render();
	await click("File transfer");
	await page.user.type(page.screen.getByLabelText("Project path"), "files/a.txt");
	await page.user.type(page.screen.getByLabelText("Selector"), "#file");
	await click("Transfer");
	await page.screen.findByText("Done");
	assert.deepEqual(commands.at(-1), { action: "upload", selector: "#file", path: "files/a.txt" });
	await page.user.selectOptions(page.screen.getByLabelText("Transfer direction"), "download");
	await click("Transfer");
	await page.screen.findByText("Done");
	assert.deepEqual(commands.at(-1), { action: "download", selector: "#file", path: "files/a.txt" });
});

it("leaves setup to the owner when browser settings are unavailable", async () => {
	page.render(<BrowserPane run={async () => ({ installation: "Chromium required" })} send={async () => {}} />);
	await page.screen.findByText(/Ask the Pi owner/);
	assert.equal(page.screen.queryByRole("button", { name: "Install Chromium" }), null);
});

it("offers a one-click install then opens the first tab", async () => {
	let installed = false;
	page.render(
		<BrowserPane
			kernelSetup={<button type="button">Use KERNEL ☁️</button>}
			run={async (command) => {
				if (command.action === "install") installed = true;
				return installed ? { state: initial } : { installation: "Chromium required" };
			}}
			send={async () => {}}
		/>,
	);
	await page.screen.findByText("Chromium required");
	await click("Install Chromium");
	await page.screen.findByAltText("Browser page");
});

it("creates and selects a profile and vault inline without losing the chosen proxy", async () => {
	const initial: Settings = { config: { kind: "local" }, account: "demo", useAsDefault: false };
	let saved: Config | undefined;
	let useAsDefault: boolean | undefined;
	page.render(
		<BrowserSettings
			initial={initial}
			close={() => {}}
			configure={async (command) => {
				if (command.action === "save") {
					saved = command.config;
					useAsDefault = command.useAsDefault;
				}
				if (command.action === "create")
					return { ...initial, created: { id: `${command.resource}-id`, name: command.name } };
				return { ...initial, profiles: [], vaults: [], proxies: [{ id: "p", name: "Private" }] };
			}}
		/>,
	);
	await click("Kernel");
	await page.user.selectOptions(await page.screen.findByLabelText("Proxy"), "p");
	for (const name of ["profile", "vault"]) {
		await click(`+ New ${name}`);
		await page.user.type(await page.screen.findByLabelText(`New ${name} name`), "Demo");
		await click("Create");
	}
	const checkbox = await page.screen.findByRole("checkbox", { name: "Use as default for new sessions" });
	assert.equal(checkbox.matches(":checked"), false);
	await page.user.click(checkbox);
	await click("Save changes");
	assert.equal(useAsDefault, true);
	assert.deepEqual(saved, { kind: "kernel", proxy: { id: "p" }, profile: "profile-id", vaults: ["vault-id"] });
});
