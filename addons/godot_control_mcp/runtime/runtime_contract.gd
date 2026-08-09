extends RefCounted

const MANIFEST_VERSION := 2
const PROTOCOL_VERSION := 2
const ADDON_FINGERPRINT := "07335e783e162e6b64604c615d4b2173bb3c027ff26d75102a8667776ed280f6"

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
