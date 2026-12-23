import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { chromium } from "playwright";

// The plugin's Playwright version chooses the matching Chromium build. Never run
// an unpinned package from the network or use the user's personal browser.
export class Installer {
	private child?: ChildProcess;
	private status = "Run locally on the machine hosting Pi.";

	get required(): string | undefined {
		return this.child || !existsSync(chromium.executablePath()) ? this.status : undefined;
	}

	start() {
		if (this.child || !this.required) return;
		const manifest = createRequire(pluginFile("package.json")).resolve("playwright/package.json");
		const child = spawn(process.execPath, [join(dirname(manifest), "cli.js"), "install", "chromium", "--no-shell"], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.child = child;
		this.status = "Downloading Chromium…";
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			const percent = text.match(/\d+%/g)?.at(-1);
			if (percent) this.status = `Downloading Chromium… ${percent}`;
		});
		child.stderr.resume();
		child.once("error", () => {
			this.status = "Could not start the Playwright installer.";
		});
		child.once("close", (code) => {
			this.child = undefined;
			this.status =
				code === 0
					? "Chromium is not installed."
					: "Chromium installation failed. Check connectivity and disk space, then retry.";
		});
	}

	stop() {
		this.child?.kill();
	}
}
