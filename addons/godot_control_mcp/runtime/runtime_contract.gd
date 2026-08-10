extends RefCounted

const MANIFEST_VERSION := 2
const PROTOCOL_VERSION := 2
const ADDON_FINGERPRINT := "8b4d32e190a9f8b13d0cf315fe58402e12425f8f2c8324ced198e61bdf40d3ef"
const SUPPORTED_VERSIONS: Array[Dictionary] = [
	{"major": 4, "minor": 6, "patch": 2},
	{"major": 4, "minor": 7, "patchRange": [0, 99]},
]

const CAPABILITIES: Array[String] = [
	"scene_tree", "get_node", "input", "input_observe", "wait_physics", "screenshot", "snapshot", "physics_probe", "viewports",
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
