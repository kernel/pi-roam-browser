import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import { SignInForm, SignInResume } from "@earendil-works/pi-roam/v1/web/auth";
import { useEffect, useEffectEvent, useState } from "react";
import { BrowserToolsKind } from "./contract.ts";
import styles from "./pane.module.css";
import type { Configure, Remote, Settings } from "./settings.ts";

type Props = {
	initial: Settings;
	startOnKernel?: boolean;
	openAfterSave?: () => Promise<void>;
	configure: (command: Configure) => Promise<Settings>;
	close: () => void;
};

export function KernelSetup({ initial, configure, open }: Pick<Props, "initial" | "configure"> & { open: () => void }) {
	const [error, setError] = useState("");
	if (initial.account)
		return (
			<button type="button" className={styles.setupButton} onClick={open}>
				Use KERNEL ☁️
			</button>
		);
	return (
		<SignInResume value="started-here">
			<SignInForm
				flow={flowOf(BrowserToolsKind)}
				label="Connect your KERNEL account ☁️"
				name="Kernel"
				methods={["oauth"]}
				onDone={(attempt) =>
					void configure({ action: "connect", attempt }).then(open, (reason) => setError(String(reason)))
				}
			/>
			{error && <div role="alert">{error}</div>}
		</SignInResume>
	);
}

export function BrowserSettings({ initial, startOnKernel, configure, close, openAfterSave }: Props) {
	const [remote, setRemote] = useState(startOnKernel || initial.config.kind === "kernel");
	const [draft, setDraft] = useState<Remote>(
		initial.config.kind === "kernel" ? initial.config : { kind: "kernel", proxy: { mode: "auto" }, vaults: [] },
	);
	const [data, setData] = useState(initial);
	const [useAsDefault, setUseAsDefault] = useState(initial.useAsDefault ?? false);
	const [adding, setAdding] = useState<"profile" | "vault">();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	async function apply(command: Configure) {
		setBusy(true);
		setError("");
		try {
			const next = await configure(command);
			if (command.action === "save") {
				if (command.config.kind === "kernel") await openAfterSave?.();
				return close();
			}
			if (command.action === "disconnect") {
				setUseAsDefault(false);
				setDraft({ kind: "kernel", proxy: { mode: "auto" }, vaults: [] });
			}
			if (command.action === "create" && next.created) {
				const item = next.created;
				if (command.resource === "profile") setDraft({ ...draft, profile: item.id });
				else setDraft({ ...draft, vaults: [...new Set([...draft.vaults, item.id])] });
				const key = command.resource === "profile" ? "profiles" : "vaults";
				setData({ ...data, [key]: [...(data[key] ?? []).filter((row) => row.id !== item.id), item] });
				setAdding(undefined);
			} else setData(next);
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}
	const load = useEffectEvent(() => apply({ action: "resources" }));
	useEffect(() => {
		if (remote && data.account) void load();
	}, [remote, data.account]);
	function create(resource: "profile" | "vault") {
		if (adding !== resource) return null;
		return (
			<form
				className={styles.row}
				onSubmit={(event) => {
					event.preventDefault();
					void apply({ action: "create", resource, name: event.currentTarget.querySelector("input")!.value });
				}}
			>
				<input
					aria-label={`New ${resource} name`}
					name="name"
					placeholder={`${resource} name`}
					required
					maxLength={255}
					pattern="[a-zA-Z0-9._\-]+"
				/>
				<button type="button" onClick={() => setAdding(undefined)}>
					Cancel
				</button>
				<button className={styles.primary} type="submit">
					Create
				</button>
			</form>
		);
	}
	const proxy = draft.proxy;
	const unavailable = draft.vaults.filter((id) => data.vaults && !data.vaults.some((v) => v.id === id));
	return (
		<div className={styles.pane}>
			<fieldset className={styles.settings} disabled={busy}>
				<legend>Browser</legend>
				<div className={styles.choice}>
					<button type="button" aria-pressed={!remote} onClick={() => setRemote(false)}>
						This device
					</button>
					<button type="button" aria-pressed={remote} onClick={() => setRemote(true)}>
						Kernel
					</button>
				</div>
				{!remote ? (
					<p>Run Chromium on the machine hosting Pi.</p>
				) : !data.account ? (
					<section>
						<SignInForm
							flow={flowOf(BrowserToolsKind)}
							label="Connect Kernel"
							name="Kernel"
							methods={["oauth"]}
							onDone={(attempt) => void apply({ action: "connect", attempt })}
						/>
					</section>
				) : (
					<>
						<section>
							<header>
								Connected to Kernel
								<button type="button" onClick={() => void apply({ action: "disconnect" })}>
									Disconnect
								</button>
							</header>
							<p>{data.account}</p>
						</section>
						{data.profiles && (
							<section>
								<header>
									Profile
									<button type="button" onClick={() => setAdding("profile")}>
										+ New profile
									</button>
								</header>
								<p>Keep cookies and sign-ins between browser sessions.</p>
								<select
									aria-label="Profile"
									value={draft.profile ?? ""}
									onChange={(e) => setDraft({ ...draft, profile: e.target.value || undefined })}
								>
									<option value="">No profile</option>
									{draft.profile && !data.profiles.some((p) => p.id === draft.profile) && (
										<option value={draft.profile}>Unavailable profile</option>
									)}
									{data.profiles.map((p) => (
										<option key={p.id} value={p.id}>
											{p.name}
										</option>
									))}
								</select>
								{create("profile")}
							</section>
						)}
						<section>
							<header>Proxy</header>
							<p>Automatic challenge handling is enabled.</p>
							<select
								aria-label="Proxy"
								value={"id" in proxy ? proxy.id : proxy.mode}
								onChange={(e) => {
									const id = e.target.value;
									setDraft({ ...draft, proxy: id === "auto" || id === "direct" ? { mode: id } : { id } });
								}}
							>
								<option value="auto">Automatic</option>
								<option value="direct">Direct — no proxy</option>
								{"id" in proxy && !data.proxies?.some((p) => p.id === proxy.id) && (
									<option value={proxy.id}>Unavailable proxy</option>
								)}
								{data.proxies?.map((p) => (
									<option key={p.id} value={p.id}>
										{p.name}
									</option>
								))}
							</select>
						</section>
						{data.vaults && (
							<section>
								<header>
									Vault
									<button
										type="button"
										disabled={draft.vaults.length >= 20}
										onClick={() => setAdding("vault")}
									>
										+ New vault
									</button>
								</header>
								<p>Choose what credentials the browser has access to.</p>
								{[...data.vaults, ...unavailable.map((id) => ({ id, name: `Unavailable vault (${id})` }))].map(
									({ id, name }) => (
										<label key={id}>
											{name}
											<input
												type="checkbox"
												checked={draft.vaults.includes(id)}
												disabled={draft.vaults.length >= 20 && !draft.vaults.includes(id)}
												onChange={(e) =>
													setDraft({
														...draft,
														vaults: e.target.checked
															? [...draft.vaults, id]
															: draft.vaults.filter((v) => v !== id),
													})
												}
											/>
										</label>
									),
								)}
								{create("vault")}
							</section>
						)}
						{data.useAsDefault !== undefined && (
							<section>
								<label>
									Use as default for new sessions
									<input
										type="checkbox"
										checked={useAsDefault}
										onChange={(e) => setUseAsDefault(e.target.checked)}
									/>
								</label>
								<p>
									Reuse this profile, proxy and vaults in new personal chats. Shared chats and existing project
									settings are excluded.
								</p>
							</section>
						)}
						<p>
							Anyone with access to this Pi Roam session may access the browser's signed-in sites and use
							credentials from the selected vaults and profile.
						</p>
					</>
				)}
				{error && (
					<div role="alert" className={styles.error}>
						{error}
					</div>
				)}
				<p>Saving closes open browsers in this project.</p>
				<footer>
					<button type="button" onClick={close}>
						Cancel
					</button>
					<button
						type="button"
						className={styles.primary}
						disabled={remote && !data.account}
						onClick={() =>
							void apply({
								action: "save",
								config: remote ? draft : { kind: "local" },
								useAsDefault: remote && useAsDefault,
							})
						}
					>
						{remote && openAfterSave ? "Save and open" : "Save changes"}
					</button>
				</footer>
			</fieldset>
		</div>
	);
}
