extends RefCounted

const Contract = preload("runtime_contract.gd")

const MANIFEST_VERSION := Contract.MANIFEST_VERSION
const PROTOCOL_VERSION := Contract.PROTOCOL_VERSION
const ADDON_FINGERPRINT := Contract.ADDON_FINGERPRINT
const CAPABILITIES: Array[String] = Contract.CAPABILITIES
const ERROR_CODES: Array[String] = Contract.ERROR_CODES
const MIN_TOKEN_BYTES := 32
const MAX_TOKEN_BYTES := 256
const LAUNCHER_RESOURCE := "res://addons/godot_control_mcp/runtime/runtime_launcher.gd"
const BRIDGE_RESOURCE := "res://addons/godot_control_mcp/runtime/bridge_manifest.gd"
