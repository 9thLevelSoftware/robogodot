extends RefCounted

const MANIFEST_VERSION := 2
const PROTOCOL_VERSION := 2
const ADDON_FINGERPRINT := "d4c76980a457d4d8954b04895daf409e33ea0dc03e464d02f432d2441af50d44"

const CAPABILITIES: Array[String] = [
	"scene_tree", "get_node", "input", "screenshot", "snapshot",
]

const ERROR_CODES: Array[String] = [
	"invalid_request", "unsupported_method", "invalid_params",
	"node_not_found", "capability_unavailable", "deadline_exceeded",
	"render_unavailable", "internal_error",
]

static func capability_map() -> Dictionary:
	var result := {}
	for cap in CAPABILITIES:
		result[cap] = true
	return result
