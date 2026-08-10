extends RefCounted

const MANIFEST_VERSION := 2
const PROTOCOL_VERSION := 2
const ADDON_FINGERPRINT := "0e781e13d0dbeb49d65e3c701f4493769292bca18e5c5a81066fc05c6e217dc0"

const CAPABILITIES: Array[String] = [
	"scene_tree", "get_node", "input", "input_observe", "wait_physics", "screenshot", "snapshot",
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
