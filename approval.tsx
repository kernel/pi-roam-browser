import { ButtonLink, CopyButton, Stack } from "@earendil-works/elanor-react";
import { useAction, useHeld, useLinkHref } from "@earendil-works/pi-roam/v1/web";
import type { EntryRendererProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useState } from "react";
import { type ApprovalData, approvalPath, approvalPrefix, Browser } from "./contract.ts";

const read = ["mode", "notice"] as const;

export function ApprovalCard({ session, conversation, entry }: EntryRendererProps<ApprovalData>) {
	const hold = useHeld(Browser, { session }, read);
	const browser = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(browser);
	const href = useLinkHref();
	const [reference, setReference] = useState<string | null>(null);
	const { id } = entry.data;
	useEffect(() => {
		setReference(null);
		if (!browser || browser.data.mode === "local" || browser.data.mode === "kernel") return;
		let current = true;
		void overlap((ctx) => browser.plain.approval({ conversation, id }, ctx)).then((result) => {
			if (current && result.kind === "done") setReference(result.value);
		});
		return () => {
			current = false;
		};
	}, [browser, overlap, conversation, id]);
	if (!reference) return null;
	return (
		<Stack direction="row" align="center" gap="small">
			<ButtonLink href={`${href(approvalPath)}#${reference}`} target="_blank" rel="noreferrer noopener">
				Review in 1Password ↗
			</ButtonLink>
			<CopyButton aria-label="Copy 1Password link" copiedLabel="Copied" value={approvalPrefix + reference} />
		</Stack>
	);
}
