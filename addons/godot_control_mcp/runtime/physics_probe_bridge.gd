extends RefCounted

const MAX_RANGE := 10000.0
const MIN_HALF_EXTENT := 0.01
const MAX_HALF_EXTENT := 1000.0
const MAX_EXCLUDES := 32
const MAX_RESULTS := 32
const MAX_PATH_BYTES := 1024
const MAX_MASK := 0xffffffff

func probe(root: Node, params: Dictionary) -> Dictionary:
	var probe_type: Variant = params.get("type")
	if not probe_type is String or probe_type not in ["ray", "overlap_box", "body_state"]:
		return {"error":"invalid probe type"}
	if root == null or not root is Node3D:
		return {"error":"physics world unavailable"}
	# Every probe is deliberately sampled after one physics frame so callers never
	# observe a direct-space-state query from the middle of a physics step.
	await root.get_tree().physics_frame
	var world := (root as Node3D).get_world_3d()
	if world == null:
		return {"error":"physics world unavailable"}
	var space_state := world.direct_space_state
	match probe_type:
		"ray":
			return _ray(root, space_state, params)
		"overlap_box":
			return _overlap_box(root, space_state, params)
		"body_state":
			return _body_state(root, space_state, params)
	return {"error":"invalid probe type"}

func _ray(root: Node, space_state: PhysicsDirectSpaceState3D, params: Dictionary) -> Dictionary:
	var from := _vector3(params.get("from"))
	var to := _vector3(params.get("to"))
	if from == null or to == null or from.distance_to(to) > MAX_RANGE:
		return {"error":"invalid ray"}
	var collision_mask := _collision_mask(params.get("collision_mask", MAX_MASK))
	if collision_mask == null:
		return {"error":"invalid collision mask"}
	var excludes := _exclude_rids(root, params.get("exclude", []))
	if excludes == null:
		return {"error":"invalid exclude paths"}
	var query := PhysicsRayQueryParameters3D.create(from, to)
	query.collision_mask = int(collision_mask)
	query.exclude = excludes
	var hit: Dictionary = space_state.intersect_ray(query)
	if hit.is_empty():
		return {"hit":false}
	var point: Variant = hit.get("position")
	var normal: Variant = hit.get("normal")
	var collider: Variant = hit.get("collider")
	if not point is Vector3 or not normal is Vector3 or collider == null:
		return {"error":"invalid ray result"}
	var result := {"hit":true, "point":_tag_vector3(point), "normal":_tag_vector3(normal)}
	result.merge(_collider_record(root, collider))
	var shape_index: Variant = hit.get("shape", -1)
	if not _bounded_integer(shape_index, 0, 0x7fffffff):
		return {"error":"invalid ray result"}
	result["shape_index"] = int(shape_index)
	return result

func _overlap_box(root: Node, space_state: PhysicsDirectSpaceState3D, params: Dictionary) -> Dictionary:
	var transform := _transform3d(params.get("transform"))
	var half_extents := _vector3(params.get("half_extents"))
	if transform == null or half_extents == null:
		return {"error":"invalid overlap box"}
	if not _bounded_component(half_extents.x, MIN_HALF_EXTENT, MAX_HALF_EXTENT) or not _bounded_component(half_extents.y, MIN_HALF_EXTENT, MAX_HALF_EXTENT) or not _bounded_component(half_extents.z, MIN_HALF_EXTENT, MAX_HALF_EXTENT):
		return {"error":"invalid overlap box"}
	var collision_mask := _collision_mask(params.get("collision_mask", MAX_MASK))
	if collision_mask == null:
		return {"error":"invalid collision mask"}
	var shape := BoxShape3D.new()
	shape.size = half_extents * 2.0
	var query := PhysicsShapeQueryParameters3D.new()
	query.shape = shape
	query.transform = transform
	query.collision_mask = int(collision_mask)
	var raw_results: Array = space_state.intersect_shape(query, MAX_RESULTS)
	var results: Array = []
	for item in raw_results:
		if not item is Dictionary:
			return {"error":"invalid overlap result"}
		var collider: Variant = item.get("collider")
		if collider == null:
			return {"error":"invalid overlap result"}
		results.append(_collider_record(root, collider))
		if results.size() >= MAX_RESULTS:
			break
	return {"results":results}

func _body_state(root: Node, _space_state: PhysicsDirectSpaceState3D, params: Dictionary) -> Dictionary:
	var path: Variant = params.get("path")
	if not _valid_path(path):
		return {"error":"invalid body path"}
	var node := root.get_node_or_null(NodePath(path))
	if node == null or (node != root and not root.is_ancestor_of(node)) or not node is CollisionObject3D:
		return {"error":"invalid body path"}
	var body := node as CollisionObject3D
	var shapes: Array = []
	for owner_id in body.get_shape_owners():
		var shape_count := body.shape_owner_get_shape_count(owner_id)
		for shape_index in range(shape_count):
			if shapes.size() >= MAX_RESULTS:
				return {"collision_layer":body.collision_layer, "collision_mask":body.collision_mask, "shapes":shapes}
			var shape := body.shape_owner_get_shape(owner_id, shape_index)
			if shape == null:
				return {"error":"invalid body shape"}
			var shape_transform := _tag_transform(body.shape_owner_get_transform(owner_id))
			if shape_transform == null:
				return {"error":"invalid body shape"}
			shapes.append({
				"shape_type":String(shape.get_class()),
				"disabled":body.is_shape_owner_disabled(owner_id),
				"transform":shape_transform,
			})
	return {"collision_layer":body.collision_layer, "collision_mask":body.collision_mask, "shapes":shapes}

func _exclude_rids(root: Node, value: Variant) -> Variant:
	if not value is Array or value.size() > MAX_EXCLUDES:
		return null
	var result: Array = []
	for path in value:
		if not _valid_path(path):
			return null
		var node := root.get_node_or_null(NodePath(path))
		if node == null or (node != root and not root.is_ancestor_of(node)) or not node is CollisionObject3D:
			return null
		result.append((node as CollisionObject3D).get_rid())
	return result

func _collider_record(root: Node, collider: Variant) -> Dictionary:
	if not collider is Object:
		return {}
	var object := collider as Object
	var result := {"collider_class":String(object.get_class()), "collider_instance_id":object.get_instance_id()}
	if collider is Node:
		var node := collider as Node
		if node == root or root.is_ancestor_of(node):
			result["collider_path"] = str(root.get_path_to(node))
	return result

func _vector3(value: Variant) -> Variant:
	if not value is Dictionary or value.get("type") != "Vector3":
		return null
	var x: Variant = value.get("x")
	var y: Variant = value.get("y")
	var z: Variant = value.get("z")
	if not _finite_number(x) or not _finite_number(y) or not _finite_number(z):
		return null
	return Vector3(float(x), float(y), float(z))

func _transform3d(value: Variant) -> Variant:
	if not value is Dictionary or value.get("type") != "Transform3D":
		return null
	var basis: Variant = value.get("basis")
	var x := _vector3(basis.get("x")) if basis is Dictionary else null
	var y := _vector3(basis.get("y")) if basis is Dictionary else null
	var z := _vector3(basis.get("z")) if basis is Dictionary else null
	var origin := _vector3(value.get("origin"))
	if x == null or y == null or z == null or origin == null:
		return null
	var parsed_basis := Basis()
	parsed_basis.x = x
	parsed_basis.y = y
	parsed_basis.z = z
	return Transform3D(parsed_basis, origin)

func _tag_transform(value: Transform3D) -> Variant:
	var origin := _tag_vector3(value.origin)
	var x := _tag_vector3(value.basis.x)
	var y := _tag_vector3(value.basis.y)
	var z := _tag_vector3(value.basis.z)
	if origin == null or x == null or y == null or z == null:
		return null
	return {"type":"Transform3D", "basis":{"x":x, "y":y, "z":z}, "origin":origin}

func _tag_vector3(value: Vector3) -> Variant:
	if not is_finite(value.x) or not is_finite(value.y) or not is_finite(value.z):
		return null
	return {"type":"Vector3", "x":value.x, "y":value.y, "z":value.z}

func _collision_mask(value: Variant) -> Variant:
	if not _bounded_integer(value, 0, MAX_MASK):
		return null
	return int(value)

func _bounded_component(value: Variant, minimum: float, maximum: float) -> bool:
	return _finite_number(value) and float(value) >= minimum and float(value) <= maximum

func _finite_number(value: Variant) -> bool:
	return (value is int or value is float) and is_finite(float(value))

func _bounded_integer(value: Variant, minimum: int, maximum: int) -> bool:
	return _finite_number(value) and float(value) == floor(float(value)) and int(value) >= minimum and int(value) <= maximum

func _valid_path(value: Variant) -> bool:
	if not value is String or value.is_empty() or value.to_utf8_buffer().size() > MAX_PATH_BYTES:
		return false
	if value == ".":
		return true
	if value.begins_with("/") or value.contains("\\") or value.contains(":"):
		return false
	for part in value.split("/"):
		if part.is_empty() or part == "." or part == "..":
			return false
	var node_path := NodePath(value)
	if node_path.is_absolute() or node_path.get_subname_count() > 0:
		return false
	for index in node_path.get_name_count():
		var part := String(node_path.get_name(index))
		if part.is_empty() or part == "." or part == "..":
			return false
	return true
