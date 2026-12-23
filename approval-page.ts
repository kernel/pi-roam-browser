import { createHash } from "node:crypto";
import type { HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { approvalPrefix } from "./contract.ts";

// Roam's Mac app only hands web and mail links to the system browser. The reference travels
// in the fragment, never in the HTTP request. Only a human click can open the native app.
const script = `
const reference = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
if (/^[A-Za-z0-9_-]+$/.test(reference) && reference.length <= 65536) {
	const link = document.querySelector('a');
	link.href = '${approvalPrefix}' + reference;
	link.hidden = false;
	document.querySelector('p').textContent = 'Review the requested login in 1Password. Approve only if you started this request, then return to Pi.';
}`;
const style = `
:root { color-scheme:light dark; font:16px/1.5 system-ui }
body { max-width:28rem; margin:15vh auto; padding:1rem }
h1 { font-size:1.3rem }
a { display:inline-block; background:#1858bc; color:white; text-decoration:none; padding:.6rem 1rem; border-radius:.5rem }
a[hidden] { display:none }
`;

function hash(source: string) {
	return `sha256-${createHash("sha256").update(source).digest("base64")}`;
}

export async function approvalPage(): Promise<HttpResponse> {
	return {
		kind: "html",
		headers: {
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"Content-Security-Policy": `default-src 'none'; script-src '${hash(script)}'; style-src '${hash(style)}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
		},
		body: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>1Password access request · Pi Roam</title>
<style>${style}</style>
<h1>1Password access request</h1><p>Return to Pi and open the latest request from chat.</p>
<a hidden>Open 1Password</a><script>${script}</script></html>`,
	};
}
