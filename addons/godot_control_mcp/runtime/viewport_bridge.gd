extends RefCounted

const MAX_VIEWPORTS := 32
const MAX_PATH_BYTES := 1024

func viewports(root: Node, _params: Dictionary) -> Dictionary:
	if root == null: return {"error":"viewport root unavailable"}
	var root_viewport := root.get_viewport()
	if root_viewport == null: return {"error":"viewport root unavailable"}
	var output: Array = []
	var visited := {}
	visited[root_viewport.get_instance_id()] = true
	output.append(_record(root, root_viewport, "."))
	_walk(root, root, output, visited)
	return {"viewports":output}

func resolve(root: Node, root_viewport: Viewport, value: Variant) -> Dictionary:
	if root == null or root_viewport == null: return {"error":"screenshot viewport unavailable"}
	if value == null:
		var root_record := _record(root, root_viewport, ".")
		root_record["viewport"] = root_viewport
		return root_record
	if not _valid_path(value): return {"error":"invalid viewport path"}
	var path := String(value)
	if path == ".":
		if root is Viewport:
			var scene_record := _record(root, root as Viewport, ".")
			scene_record["viewport"] = root as Viewport
			return scene_record
		return {"error":"invalid viewport path"}
	var node_path := NodePath(path)
	var node := root.get_node_or_null(node_path)
	if node == null or node == root or not root.is_ancestor_of(node): return {"error":"invalid viewport path"}
	if not node is Viewport: return {"error":"invalid viewport"}
	var node_record := _record(root, node as Viewport, str(root.get_path_to(node)))
	node_record["viewport"] = node as Viewport
	return node_record

func _walk(root: Node, node: Node, output: Array, visited: Dictionary) -> void:
	if output.size() >= MAX_VIEWPORTS: return
	for index in node.get_child_count():
		if output.size() >= MAX_VIEWPORTS: return
		var child := node.get_child(index)
		if child is Viewport:
			var viewport := child as Viewport
			var identity := viewport.get_instance_id()
			if not visited.has(identity):
				visited[identity] = true
				output.append(_record(root, viewport, str(root.get_path_to(viewport))))
		_walk(root, child, output, visited)

func _record(root: Node, viewport: Viewport, path: String) -> Dictionary:
	var size := viewport.get_visible_rect().size
	if viewport is SubViewport: size = (viewport as SubViewport).size
	var record: Dictionary = {
		"path":path,
		"width":maxi(0, int(size.x)),
		"height":maxi(0, int(size.y)),
		"renderTargetEnabled":true,
	}
	if viewport is SubViewport:
		record["renderTargetEnabled"] = (viewport as SubViewport).render_target_update_mode != SubViewport.UPDATE_DISABLED
	var camera: Node = viewport.get_camera_3d()
	if camera == null: camera = viewport.get_camera_2d()
	if camera != null and (camera == root or root.is_ancestor_of(camera)):
		record["activeCamera"] = str(root.get_path_to(camera))
	return record

func _valid_path(value: Variant) -> bool:
	if not value is String or value.is_empty() or value.to_utf8_buffer().size() > MAX_PATH_BYTES: return false
	var path := String(value)
	if path == "." or path.begins_with("/") or path.contains("\\") or path.contains(":"): return path == "."
	for part in path.split("/"):
		if part.is_empty() or part == "." or part == "..": return false
	var node_path := NodePath(path)
	return not node_path.is_absolute() and node_path.get_subname_count() == 0
