extends Node3D

@export var jump_count: int = 0
@export var jump_action: StringName = &"phase5_3d_jump"

func _ready() -> void:
	print("PHASE5_3D_READY")

func _physics_process(_delta: float) -> void:
	if Input.is_action_just_pressed(jump_action):
		jump_count += 1
		print("PHASE5_3D_JUMP:%d" % jump_count)
