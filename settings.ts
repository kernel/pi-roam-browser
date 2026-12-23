import { arr, bool, lit, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";

export const Remote = obj({
	kind: lit("kernel"),
	profile: opt(str({ min: 1 })),
	proxy: union([obj({ mode: oneOf("auto", "direct") }), obj({ id: str({ min: 1 }) })]),
	vaults: arr(str({ min: 1 }), { max: 20 }),
});
export type Remote = Static<typeof Remote>;
export const Config = union([obj({ kind: lit("local") }), Remote]);
export type Config = Static<typeof Config>;
export const Configure = union([
	obj({ action: lit("read") }),
	obj({ action: lit("resources") }),
	obj({ action: lit("connect"), attempt: AttemptId }),
	obj({ action: lit("disconnect") }),
	obj({ action: lit("save"), config: Config, useAsDefault: opt(bool()) }),
	obj({
		action: lit("create"),
		resource: oneOf("profile", "vault"),
		name: str({ min: 1, max: 255, pattern: "^[a-zA-Z0-9._-]+$" }),
	}),
]);
export type Configure = Static<typeof Configure>;
const Resource = obj({ id: str(), name: str() });
export const Settings = obj({
	config: Config,
	useAsDefault: opt(bool()),
	links: opt(arr(obj({ label: str(), url: str() }))),
	account: opt(str()),
	created: opt(Resource),
	profiles: opt(arr(Resource)),
	proxies: opt(arr(Resource)),
	vaults: opt(arr(Resource)),
});
export type Settings = Static<typeof Settings>;
