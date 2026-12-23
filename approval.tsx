import { ButtonLink, CopyButton, Stack } from "@earendil-works/elanor-react";
import { useAction, useHeld, useLinkHref } from "@earendil-works/pi-roam/v1/web";
import type { EntryRendererProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { Fragment, useEffect, useState } from "react";
import { type ApprovalData, type ApprovalLinks, approvalPath, approvalPrefix, Browser } from "./contract.ts";

const read = ["mode", "notice"] as const;

export function ApprovalCard({ session, conversation, entry }: EntryRendererProps<ApprovalData>) {
	const hold = useHeld(Browser, { session }, read);
	const browser = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(browser);
	const href = useLinkHref();
	const [links, setLinks] = useState<ApprovalLinks | null>(null);
	const { id } = entry.data;
	useEffect(() => {
		setLinks(null);
		if (!browser || browser.data.mode === "local" || browser.data.mode === "kernel") return;
		let current = true;
		void overlap((ctx) => browser.plain.approval({ conversation, id }, ctx)).then((result) => {
			if (current && result.kind === "done") setLinks(result.value);
		});
		return () => {
			current = false;
		};
	}, [browser, overlap, conversation, id]);
	if (!links) return null;
	return (
		<Stack direction="row" align="center" gap="small">
			{links.map(({ label, url }) => {
				const native = url.startsWith(approvalPrefix);
				const target = native ? `${href(approvalPath)}#${url.slice(approvalPrefix.length)}` : url;
				return (
					<Fragment key={url}>
						<ButtonLink href={target} target="_blank" rel="noreferrer noopener">
							{label} ↗
						</ButtonLink>
						{native && <CopyButton aria-label="Copy 1Password link" copiedLabel="Copied" value={url} />}
					</Fragment>
				);
			})}
		</Stack>
	);
}
