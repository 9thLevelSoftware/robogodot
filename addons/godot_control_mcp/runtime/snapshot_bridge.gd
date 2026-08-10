extends RefCounted

const MAX_NODES := 16
const MAX_FIELDS := 16
const MAX_PATH_BYTES := 1024
const MAX_FIELD_BYTES := 256

const NODE3D_FIELDS := [&"position", &"rotation", &"scale", &"global_position", &"global_rotation"]
const CHARACTER_BODY_3D_FIELDS := [&"velocity", &"up_direction", &"motion_mode", &"is_on_floor"]
const COLLISION_OBJECT_3D_FIELDS := [&"collision_layer", &"collision_mask"]
const COLLISION_SHAPE_3D_FIELDS := [&"disabled"]

func snapshot(root: Node, params: Dictionary) -> Dictionary:
	var requested: Variant = params.get("nodes", [])
	if not requested is Array or requested.size() > MAX_NODES: return {"error":"invalid nodes"}
	var nodes: Array = []
	for request in requested:
		if not request is Dictionary: return {"error":"invalid node request"}
		var path: Variant = request.get("path", "")
		var fields: Variant = request.get("fields", [])
		if not _valid_path(path) or not fields is Array or fields.size() > MAX_FIELDS: return {"error":"invalid snapshot request"}
		var node_path := NodePath(path)
		var node := root.get_node_or_null(node_path)
		if node == null or (node != root and not root.is_ancestor_of(node)): return {"error":"node not found"}
		var values: Dictionary = {}
		for field in fields:
			if not field is String or field.is_empty() or field.to_utf8_buffer().size() > MAX_FIELD_BYTES: return {"error":"invalid field"}
			var tagged := _read_field(node, StringName(field))
			if tagged != null or _field_available(node, StringName(field)):
				values[field] = tagged
		nodes.append({"path":str(root.get_path_to(node)), "class":String(node.get_class()), "values":values})
	return {
		"nodes":nodes,
		"physicsFrame":Engine.get_physics_frames(),
		"renderFrame":Engine.get_frames_drawn(),
	}

func _valid_path(value: Variant) -> bool:
	if not value is String or value.is_empty() or value.to_utf8_buffer().size() > MAX_PATH_BYTES: return false
	if value != ".":
		for part in value.split("/"):
			if part.is_empty() or part == "." or part == "..": return false
	else:
		return true
	var node_path := NodePath(value)
	if node_path.is_absolute() or node_path.get_subname_count() > 0: return false
	for index in node_path.get_name_count():
		var part := String(node_path.get_name(index))
		if part.is_empty() or part == "." or part == "..": return false
	return true

func _field_available(node: Node, field: StringName) -> bool:
	if node is CharacterBody3D and field in CHARACTER_BODY_3D_FIELDS: return true
	if node is CollisionObject3D and field in COLLISION_OBJECT_3D_FIELDS: return true
	if node is CollisionShape3D and field in COLLISION_SHAPE_3D_FIELDS: return true
	return node is Node3D and field in NODE3D_FIELDS

func _read_field(node: Node, field: StringName) -> Variant:
	if node is CharacterBody3D and field in CHARACTER_BODY_3D_FIELDS:
		var character := node as CharacterBody3D
		match field:
			&"velocity": return _tag_value(character.velocity)
			&"up_direction": return _tag_value(character.up_direction)
			&"motion_mode": return character.motion_mode
			&"is_on_floor": return character.is_on_floor()
	if node is CollisionObject3D and field in COLLISION_OBJECT_3D_FIELDS:
		var collision_object := node as CollisionObject3D
		match field:
			&"collision_layer": return collision_object.collision_layer
			&"collision_mask": return collision_object.collision_mask
	if node is CollisionShape3D and field in COLLISION_SHAPE_3D_FIELDS:
		return (node as CollisionShape3D).disabled
	if node is Node3D and field in NODE3D_FIELDS:
		var node_3d := node as Node3D
		match field:
			&"position": return _tag_value(node_3d.position)
			&"rotation": return _tag_value(node_3d.rotation)
			&"scale": return _tag_value(node_3d.scale)
			&"global_position": return _tag_value(node_3d.global_position)
			&"global_rotation": return _tag_value(node_3d.global_rotation)
	return null

func _tag_value(value: Variant) -> Variant:
	if value is Vector3:
		return _tag_vector3(value)
	if value is Transform3D:
		var transform := value as Transform3D
		var origin := _tag_vector3(transform.origin)
		var basis_x := _tag_vector3(transform.basis.x)
		var basis_y := _tag_vector3(transform.basis.y)
		var basis_z := _tag_vector3(transform.basis.z)
		if origin == null or basis_x == null or basis_y == null or basis_z == null: return null
		return {"type":"Transform3D", "basis":{"x":basis_x, "y":basis_y, "z":basis_z}, "origin":origin}
	if value is bool or value is int: return value
	if value is float: return value if is_finite(value) else null
	return null

func _tag_vector3(value: Vector3) -> Variant:
	if not is_finite(value.x) or not is_finite(value.y) or not is_finite(value.z): return null
	return {"type":"Vector3", "x":value.x, "y":value.y, "z":value.z}
