extends RefCounted

const MANIFEST_VERSION := 2
const PROTOCOL_VERSION := 2
const ADDON_FINGERPRINT := "0985d9efbdf7a6b020f7255292d55c710f9f7852d7b4f9079967273bb9c0fb57"

const CAPABILITIES: Array[String] = [
	"scene_tree", "get_node", "input", "screenshot",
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
