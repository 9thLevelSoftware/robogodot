extends Node3D

@export var jump_count: int = 0
@export var jump_action: StringName = &"phase5_3d_jump"

func _ready() -> void:
	# Keep Task 1's known scene-tree failure live: this bounded 3D branch
	# intentionally exceeds the public node-path validation budget.
	var parent: Node = self
	for index in 6:
		var child := Node3D.new()
		child.name = "FixturePathBudget" + "x".repeat(200) + str(index)
		parent.add_child(child)
		parent = child
	print("PHASE5_3D_READY")

func _physics_process(_delta: float) -> void:
	if Input.is_action_just_pressed(jump_action):
		jump_count += 1
		print("PHASE5_3D_JUMP:%d" % jump_count)
