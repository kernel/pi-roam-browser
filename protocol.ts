import { int, lit, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";

export type Scope = { project: string; conversation: string; folder: string; agent: boolean };
/** A caller's scope, and what it may do beyond using the pages. */
export type Access = Scope & {
	main: boolean /** Moves files between pages and the folder. */;
	files: boolean;
	install: boolean;
};
export type Point = { x: number; y: number };
export type Viewport = { width: number; height: number };
export type Region = Point & Viewport;

/** A captured selection. Screenshots use JPEG base64 without a data URL prefix. */
export type Annotation = {
	scroll?: Point;
	url: string;
	viewport: Viewport;
	region: Region;
	screenshot: string;
	element?: string;
	styles?: Record<string, string>;
	comment: string;
};

const position = { x: num(), y: num() };
const selector = str({ min: 1, max: 16384 });
const panel = oneOf("console", "errors", "network");
export type Panel = Static<typeof panel>;

const url = str({ min: 1, max: 65536 });
const tab = { tab: str({ min: 1, max: 128 }) };
const file = { selector, path: str({ max: 4096 }) };
const size = int({ min: 100, max: 4096 });
export const parameters = {
	new: { url: opt(url) },
	navigate: { url },
	switch: tab,
	close: tab,
	back: {},
	forward: {},
	reload: {},
	tabs: {},
	screenshot: {},
	read: {},
	resize: { width: size, height: size },
	click: { selector },
	fill: { selector, text: str() },
	type: { text: str() },
	key: { key: str({ max: 128 }) },
	mouse: { event: oneOf("down", "up", "move", "click"), ...position, button: opt(oneOf("left", "middle", "right")) },
	scroll: { dx: num(), dy: num(), x: opt(num()), y: opt(num()) },
	evaluate: { script: str({ max: 1_000_000 }) },
	diagnostics: { panel },
	inspect: position,
	upload: file,
	download: file,
} as const;

export const Command = union([
	// With `viewer` (one mounted pane) the answer waits for that pane's next frame, each frame answering one request.
	obj({
		action: lit("state"),
		since: opt(int()),
		pane: opt(obj(parameters.resize)),
		viewer: opt(str({ min: 1, max: 64 })),
	}),
	obj({ action: oneOf("install", "pause", "resume", "fit") }),
	obj({ action: lit("annotate"), ...position, width: opt(num()), height: opt(num()) }),
	obj({ action: oneOf("back", "forward", "reload", "tabs", "screenshot", "read") }),
	obj({ action: lit("new"), ...parameters.new }),
	obj({ action: lit("navigate"), ...parameters.navigate }),
	obj({ action: lit("switch"), ...parameters.switch }),
	obj({ action: lit("close"), ...parameters.close }),
	obj({ action: lit("resize"), ...parameters.resize }),
	obj({ action: lit("click"), ...parameters.click }),
	obj({ action: lit("fill"), ...parameters.fill }),
	obj({ action: lit("type"), ...parameters.type }),
	obj({ action: lit("key"), ...parameters.key }),
	obj({ action: lit("mouse"), ...parameters.mouse }),
	obj({ action: lit("scroll"), ...parameters.scroll }),
	obj({ action: lit("evaluate"), ...parameters.evaluate }),
	obj({ action: lit("diagnostics"), ...parameters.diagnostics }),
	obj({ action: lit("inspect"), ...parameters.inspect }),
	obj({ action: lit("upload"), ...parameters.upload }),
	obj({ action: lit("download"), ...parameters.download }),
]);
export type Command = Static<typeof Command>;
export type BrowserState = {
	scroll?: Point;
	tabs: { id: string; title: string; url: string }[];
	active: string;
	fitPane: boolean;
	viewport: Viewport;
	/** Who acts now: `agent` while one of its calls runs, `paused` while a person keeps agents out. */
	control: "agent" | "paused" | "idle";
	revision: number;
	/** The page as a picture: JPEG while it moves, WebP once it is still. */
	frame?: Uint8Array<ArrayBuffer>;
};
export type Reply = {
	state?: BrowserState;
	result?: unknown;
	annotation?: Annotation;
	screenshot?: string;
	installation?: string;
};
