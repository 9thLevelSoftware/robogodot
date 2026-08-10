extends RefCounted

const MAX_DEPTH := 32
const MAX_NODES := 1000
const MAX_TREE_BYTES := 120 * 1024
const MAX_CHILDREN := 500
const MAX_PROPERTIES := 64
const SAFE_PROPERTIES := [&"name", &"process_mode", &"process_priority", &"visible", &"position", &"rotation", &"scale", &"modulate", &"self_modulate", &"z_index"]

func scene_tree(root: Node, params: Dictionary) -> Dictionary:
	var raw_depth: Variant = params.get("maxDepth", 8)
	if not (raw_depth is int or raw_depth is float): return {"error":"invalid max depth"}
	var numeric_depth := float(raw_depth)
	if not is_finite(numeric_depth) or numeric_depth != floor(numeric_depth): return {"error":"invalid max depth"}
	var depth: int = clampi(int(numeric_depth), 0, MAX_DEPTH)
	var nodes: Array = []
	var truncated := {"nodes":false, "depth":false, "bytes":false, "children":false}
	_walk(root, root, 0, depth, nodes, {}, truncated)
	return {"nodes":nodes, "truncated":truncated}

func _walk(base: Node, node: Node, depth: int, maximum: int, output: Array, visited: Dictionary, truncated: Dictionary) -> void:
	if truncated.bytes: return
	if output.size() >= MAX_NODES:
		truncated.nodes = true
		return
	var identity := node.get_instance_id()
	if visited.has(identity): return
	visited[identity] = true
	var record := {"path":str(base.get_path_to(node)), "name":String(node.name), "type":String(node.get_class()), "depth":depth}
	var candidate: Array = output.duplicate()
	candidate.append(record)
	if _tree_response_bytes(candidate) > MAX_TREE_BYTES:
		truncated.bytes = true
		return
	output.append(record)
	var child_count := node.get_child_count()
	if child_count > MAX_CHILDREN: truncated.children = true
	if depth >= maximum:
		if child_count > 0: truncated.depth = true
		return
	var child_limit := mini(child_count, MAX_CHILDREN)
	for index in range(child_limit):
		if truncated.bytes: return
		_walk(base, node.get_child(index), depth + 1, maximum, output, visited, truncated)

func _tree_response_bytes(nodes: Array) -> int:
	var value := {"nodes":nodes, "truncated":{"nodes":false, "depth":false, "bytes":false, "children":false}}
	return JSON.stringify(value).to_utf8_buffer().size()

func get_node(root: Node, params: Dictionary) -> Dictionary:
	var path: Variant = params.get("path", "")
	if not path is String or path.length() > 1024: return {"error":"invalid path"}
	var node_path := NodePath(path)
	if node_path.is_absolute(): return {"error":"invalid path"}
	for index in node_path.get_name_count():
		if String(node_path.get_name(index)) == "..": return {"error":"invalid path"}
	var node := root.get_node_or_null(node_path)
	if node == null: return {"error":"node not found"}
	var requested: Variant = params.get("properties", [])
	if not requested is Array or requested.size() > MAX_PROPERTIES: return {"error":"invalid properties"}
	var properties := {}
	for property in requested:
		if not property is String or property.to_utf8_buffer().size() > 256: return {"error":"invalid property"}
		var allowed := StringName(property) in SAFE_PROPERTIES
		for info in node.get_property_list():
			if info.name == property and int(info.usage) & PROPERTY_USAGE_SCRIPT_VARIABLE != 0: allowed = false; break
		if not allowed: continue
		var raw: Variant = node.get(property); var value := _safe_value(raw)
		if value != null or raw == null: properties[property] = value
	return {"path":str(root.get_path_to(node)), "type":String(node.get_class()), "properties":properties}

func _safe_value(value: Variant) -> Variant:
	if value == null or value is bool or value is int or value is String: return value
	if value is StringName: return String(value)
	if value is float: return value if is_finite(value) else null
	if value is Vector2: return {"type":"Vector2", "x":value.x, "y":value.y}
	if value is Vector3: return {"type":"Vector3", "x":value.x, "y":value.y, "z":value.z}
	if value is Color: return {"type":"Color", "r":value.r, "g":value.g, "b":value.b, "a":value.a}
	if value is NodePath: return {"type":"NodePath", "value":str(value)}
	return null
