extends RefCounted

const MANIFEST_VERSION := 2
const PROTOCOL_VERSION := 2
const ADDON_FINGERPRINT := "7dd1e5308a6293c6a9e5a3be15c4be659d871ab6800cc7bffcf8d3188404eb83"

const CAPABILITIES: Array[String] = [
	"scene_tree", "get_node", "input", "input_observe", "wait_physics", "screenshot", "snapshot", "physics_probe",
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
