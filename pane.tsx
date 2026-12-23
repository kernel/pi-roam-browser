import {
	AddIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CloseIcon,
	CodeIcon,
	ComputerIcon,
	DrawIcon,
	RefreshIcon,
	UploadFileIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useRef, useState } from "react";
import styles from "./pane.module.css";
import type { Annotation, BrowserState, Command, Panel, Reply } from "./protocol.ts";
import { bounds, Screen } from "./screen.tsx";
import { type Run, useBrowser } from "./use-browser.ts";

type BrowserProps = {
	kernelSetup?: ReactNode;
	remote?: boolean;
	run: Run;
	send: (annotations: Annotation[], message: string) => Promise<void>;
};
type Note = { id: number; tab: string; annotation: Annotation };
type Tool = "annotate" | "files" | "elements" | Panel;
type Action = (command: Command, done?: (reply: Reply) => void) => void;

function target(value: string) {
	if (/^(https?:\/\/|about:blank$)/i.test(value)) return value;
	return /^(localhost|127\.0\.0\.1|\[::1\])(?:[:/?#]|$)/i.test(value) ? `http://${value}` : `https://${value}`;
}

function Navigation({ state, act }: { state: BrowserState; act: Action }) {
	const tab = state.tabs.find((t) => t.id === state.active);
	const [draft, setDraft] = useState<string>();
	return (
		<>
			<div className={styles.tabs}>
				{state.tabs.map((t) => (
					<div key={t.id} data-active={t.id === state.active}>
						<button
							type="button"
							title={t.url}
							aria-current={t.id === state.active}
							onClick={() => act({ action: "switch", tab: t.id })}
						>
							{t.title || (t.url === "about:blank" ? "New tab" : t.url)}
						</button>
						<button
							type="button"
							aria-label={`Close ${t.title || "tab"}`}
							onClick={() => act({ action: "close", tab: t.id })}
						>
							<CloseIcon size={14} />
						</button>
					</div>
				))}
				<button type="button" title="New tab" aria-label="New tab" onClick={() => act({ action: "new" })}>
					<AddIcon />
				</button>
			</div>
			<form
				className={styles.bar}
				onSubmit={(e) => {
					e.preventDefault();
					const url = draft?.trim();
					if (url) act({ action: tab ? "navigate" : "new", url: target(url) }, () => setDraft(undefined));
				}}
			>
				<button
					type="button"
					disabled={!tab}
					title="Back"
					aria-label="Back"
					onClick={() => act({ action: "back" })}
				>
					<ChevronLeftIcon />
				</button>
				<button
					type="button"
					disabled={!tab}
					title="Forward"
					aria-label="Forward"
					onClick={() => act({ action: "forward" })}
				>
					<ChevronRightIcon />
				</button>
				<button
					type="button"
					disabled={!tab}
					title="Reload"
					aria-label="Reload"
					onClick={() => act({ action: "reload" })}
				>
					<RefreshIcon size={17} />
				</button>
				<input
					aria-label="Address"
					placeholder="Enter a URL"
					autoComplete="off"
					spellCheck={false}
					inputMode="url"
					value={draft ?? (tab?.url === "about:blank" ? "" : (tab?.url ?? ""))}
					onChange={(e) => setDraft(e.target.value)}
					onFocus={(e) => e.target.select()}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							setDraft(undefined);
							e.currentTarget.blur();
						}
					}}
				/>
				<button type="submit" disabled={!draft?.trim()}>
					Go
				</button>
			</form>
		</>
	);
}

const presets = { Desktop: [1280, 800], Tablet: [768, 1024], Mobile: [390, 844] };
function Responsive({ state, act }: { state: BrowserState; act: Action }) {
	const { width, height } = state.viewport;
	return (
		<form
			className={styles.row}
			onSubmit={(event) => {
				event.preventDefault();
				const data = new window.FormData(event.currentTarget);
				act({ action: "resize", width: Number(data.get("width")), height: Number(data.get("height")) });
			}}
		>
			<button type="button" aria-pressed={state.fitPane} onClick={() => act({ action: "fit" })}>
				Fit pane
			</button>
			{Object.entries(presets).map(([name, [w, h]]) => (
				<button
					type="button"
					key={name}
					aria-pressed={!state.fitPane && width === w && height === h}
					onClick={() => act({ action: "resize", width: w, height: h })}
				>
					{name}
				</button>
			))}
			<input type="number" min="100" max="4096" required aria-label="Width" name="width" defaultValue={width} />×
			<input type="number" min="100" max="4096" required aria-label="Height" name="height" defaultValue={height} />
			<button type="submit">Apply</button>
			<button type="button" onClick={() => act({ action: "resize", width: height, height: width })}>
				Rotate
			</button>
		</form>
	);
}

function Files({ act }: { act: Action }) {
	const [direction, setDirection] = useState<"upload" | "download">("upload");
	const [success, setSuccess] = useState(false);
	return (
		<form
			className={styles.row}
			onChange={() => setSuccess(false)}
			onSubmit={(e) => {
				e.preventDefault();
				const data = new window.FormData(e.currentTarget);
				act({ action: direction, selector: String(data.get("selector")), path: String(data.get("path")) }, () =>
					setSuccess(true),
				);
			}}
		>
			<select
				aria-label="Transfer direction"
				value={direction}
				onChange={(e) => setDirection(e.target.value === "download" ? "download" : "upload")}
			>
				<option value="upload">Upload</option>
				<option value="download">Download</option>
			</select>
			<input
				required
				aria-label="Selector"
				name="selector"
				placeholder={direction === "upload" ? "File input selector" : "Download link selector"}
			/>
			<input required aria-label="Project path" name="path" placeholder="Project-relative path" />
			<button type="submit">Transfer</button>
			{success && <span>Done</span>}
		</form>
	);
}

function Pin({
	note,
	index,
	state,
	edit,
	selected,
}: {
	note: Note;
	index: number;
	state: BrowserState;
	edit: () => void;
	selected: boolean;
}) {
	const { region, scroll, url, viewport, comment } = note.annotation;
	if (
		note.tab !== state.active ||
		state.tabs.find((t) => t.id === state.active)?.url !== url ||
		viewport.width !== state.viewport.width ||
		viewport.height !== state.viewport.height
	)
		return null;
	const x = region.x + (scroll?.x ?? 0) - (state.scroll?.x ?? 0);
	const y = region.y + (scroll?.y ?? 0) - (state.scroll?.y ?? 0);
	return (
		<div className={styles.anchor} data-selected={selected} style={bounds({ ...region, x, y }, viewport)}>
			<button type="button" title={comment} aria-label={`Edit comment ${index}`} onClick={edit}>
				{index}
			</button>
		</div>
	);
}

export function BrowserPane({ run, send, remote, kernelSetup }: BrowserProps) {
	const { pane, pendingSize, state, installation, installing, install, act, error, setError, connectionError } =
		useBrowser(run);
	const [tool, setTool] = useState<Tool>();
	const [output, setOutput] = useState<{ tab: string; tool: Tool; text: string }>();
	const active = state?.active ?? "";
	const display = output && output.tab === active && output.tool === tool ? output.text : "";
	const [responsive, setResponsive] = useState(false);
	const [notes, setNotes] = useState<Note[]>([]);
	const [draft, setDraft] = useState<Note>();
	const [message, setMessage] = useState("");
	const [sending, setSending] = useState(false);
	const serial = useRef(0);
	const dev = tool === "console" || tool === "errors" || tool === "network" || tool === "elements";
	const showNotes = tool === "annotate";
	const paused = state?.control === "paused";
	const size = state && `${state.viewport.width} × ${state.viewport.height}`;
	function open(next?: Tool) {
		setTool(next);
		setOutput(undefined);
		if (next === "console" || next === "errors" || next === "network") {
			act({ action: "diagnostics", panel: next }, (reply) =>
				setOutput({ tab: active, tool: next, text: Array.isArray(reply.result) ? reply.result.join("\n") : "" }),
			);
		}
	}
	function interact(command: Command) {
		if (command.action === "annotate" && (draft || sending)) return;
		act(command, (reply) => {
			if (command.action === "inspect") setOutput({ tab: active, tool: "elements", text: String(reply.result) });
			if (reply.annotation && state)
				setDraft({ id: ++serial.current, tab: state.active, annotation: reply.annotation });
		});
	}
	async function submit() {
		setSending(true);
		try {
			await send(
				notes.map((n) => n.annotation),
				message.trim(),
			);
			setNotes([]);
			setMessage("");
			open();
		} catch (reason) {
			setError(String(reason));
		} finally {
			setSending(false);
		}
	}
	const pins = draft && !notes.some((n) => n.id === draft.id) ? [...notes, draft] : notes;
	return (
		<div className={styles.pane} ref={pane}>
			{error && (
				<div className={styles.error} role="alert">
					{error}
					<button type="button" aria-label="Dismiss" onClick={() => setError("")}>
						<CloseIcon />
					</button>
				</div>
			)}
			{!state ? (
				<div className={styles.empty}>
					{connectionError || installation === undefined ? (
						<>
							<ComputerIcon size={28} />
							<span>{connectionError || "Starting browser…"}</span>
						</>
					) : !kernelSetup ? (
						<span>Ask the Pi owner to connect KERNEL or install Chromium.</span>
					) : (
						<div className={styles.setup}>
							<h2>Choose where to run your browser</h2>
							{kernelSetup}
							<p>Run in the cloud without installing Chromium.</p>
							<hr />
							<button className={styles.setupButton} type="button" disabled={installing} onClick={install}>
								{installing ? "Installing…" : "Install Chromium"}
							</button>
							<p>{installation}</p>
						</div>
					)}
				</div>
			) : (
				<>
					<Navigation key={`nav-${state.active}`} state={state} act={act} />
					<div className={styles.row}>
						<button
							type="button"
							title="Responsive mode"
							aria-label="Responsive mode"
							aria-pressed={responsive}
							onClick={() => setResponsive(!responsive)}
						>
							<ComputerIcon size={16} />
							{size}
						</button>
						<button
							type="button"
							aria-label="Annotate"
							aria-pressed={showNotes}
							onClick={() => open(showNotes ? undefined : "annotate")}
						>
							<DrawIcon size={16} />
							Annotate{notes.length > 0 && ` (${notes.length})`}
						</button>
						<button
							type="button"
							title="Developer tools"
							aria-label="Developer tools"
							aria-pressed={dev}
							onClick={() => open(dev ? undefined : "console")}
						>
							<CodeIcon />
						</button>
						{!remote && (
							<button
								type="button"
								title="File transfer"
								aria-label="File transfer"
								aria-pressed={tool === "files"}
								onClick={() => open(tool === "files" ? undefined : "files")}
							>
								<UploadFileIcon size={17} />
							</button>
						)}
					</div>
					{responsive && <Responsive key={size} state={state} act={act} />}
					{tool === "files" && <Files act={act} />}
					{state.frame && state.active ? (
						<Screen
							key={state.active}
							remote={remote}
							hover={state.control !== "agent"}
							frame={state.frame}
							viewport={state.viewport}
							pendingSize={state.fitPane && !showNotes ? pendingSize : undefined}
							mode={showNotes ? "annotate" : tool === "elements" ? "inspect" : undefined}
							action={interact}
						>
							{showNotes &&
								pins.map((note, i) => (
									<Pin
										key={note.id}
										note={note}
										state={state}
										selected={note.id === draft?.id}
										index={i + 1}
										edit={() => {
											if (!sending && !draft) setDraft(note);
										}}
									/>
								))}
						</Screen>
					) : (
						<div className={styles.empty}>
							{state.active ? "Waiting for page…" : "No open tabs. Enter a URL or open a new tab."}
						</div>
					)}
					{dev && (
						<div className={styles.panel}>
							<div className={styles.row}>
								{(["console", "network", "errors", "elements"] as const).map((name) => (
									<button type="button" key={name} aria-pressed={tool === name} onClick={() => open(name)}>
										{name[0].toUpperCase() + name.slice(1)}
									</button>
								))}
								{tool !== "elements" && (
									<button type="button" aria-label="Refresh diagnostics" onClick={() => open(tool)}>
										<RefreshIcon size={16} />
									</button>
								)}
							</div>
							<pre>
								{display ||
									(tool === "elements"
										? "Click an element to inspect it."
										: "Refresh to check for new entries.")}
							</pre>
						</div>
					)}
					{showNotes && (
						<div className={styles.panel}>
							{draft ? (
								<form
									key={draft.id}
									className={styles.row}
									onSubmit={(event) => {
										event.preventDefault();
										const comment = String(new window.FormData(event.currentTarget).get("comment")).trim();
										if (!comment) return;
										const saved = { ...draft, annotation: { ...draft.annotation, comment } };
										setNotes(pins.map((n) => (n.id === draft.id ? saved : n)));
										setDraft(undefined);
									}}
								>
									<textarea
										name="comment"
										required
										aria-label="Comment"
										placeholder="Describe the change…"
										defaultValue={draft.annotation.comment}
									/>
									<button type="button" onClick={() => setDraft(undefined)}>
										Cancel
									</button>
									<button className={styles.primary} type="submit">
										Save comment
									</button>
								</form>
							) : (
								<>
									<p>Click an element or drag a region. Each comment includes a screenshot.</p>
									{notes.map((n, i) => (
										<div key={n.id} className={styles.note}>
											<button
												type="button"
												title={n.annotation.url}
												disabled={sending}
												onClick={() => setDraft(n)}
											>
												{i + 1}. {n.annotation.comment}
											</button>
											<button
												type="button"
												disabled={sending}
												aria-label={`Delete comment ${i + 1}`}
												onClick={() => setNotes(notes.filter((item) => item !== n))}
											>
												<CloseIcon size={16} />
											</button>
										</div>
									))}
									{notes.length > 0 && (
										<div className={styles.row}>
											<textarea
												aria-label="Message to Pi"
												placeholder="Optional message…"
												value={message}
												disabled={sending}
												onChange={(e) => setMessage(e.target.value)}
											/>
											<button type="button" className={styles.primary} disabled={sending} onClick={submit}>
												Send to Pi
											</button>
										</div>
									)}
								</>
							)}
						</div>
					)}
					<div className={styles.status} data-control={state.control}>
						<span>
							{paused
								? "Pi is paused"
								: state.control === "agent"
									? "Pi is using this browser"
									: "You and Pi share this browser"}
						</span>
						{paused ? (
							<button type="button" className={styles.primary} onClick={() => act({ action: "resume" })}>
								Resume
							</button>
						) : (
							<button type="button" onClick={() => act({ action: "pause" })}>
								Pause Pi
							</button>
						)}
					</div>
				</>
			)}
		</div>
	);
}
