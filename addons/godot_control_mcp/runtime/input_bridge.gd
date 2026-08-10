extends Node

var _generation := 1
var _wait_generation := 1
var _input_sequence := 0
var _held: Dictionary = {}
var _physics_waits: Dictionary = {}
var _next_hold := 1
var _next_wait := 1

func _exit_tree() -> void:
	release_all()

func _physics_process(_delta: float) -> void:
	var current_frame := Engine.get_physics_frames()
	for id in _held.keys():
		var held: Dictionary = _held[id]
		var release_frame: Variant = held.get("releasePhysicsFrame")
		if release_frame is int and current_frame >= int(release_frame):
			_held.erase(id)
			_release(held.release)
	for id in _physics_waits.keys():
		var waiter: Dictionary = _physics_waits[id]
		if current_frame >= int(waiter.target):
			waiter.ready = true
			_physics_waits[id] = waiter

func perform(params: Dictionary) -> Dictionary:
	var kind: Variant = params.get("kind")
	var hold: Variant = params.get("holdMs", 0)
	var hold_physics: Variant = params.get("holdPhysicsFrames", 0)
	if not _bounded_integer(hold, 0, 2000) or not _bounded_integer(hold_physics, 0, 240): return {"error":"invalid hold"}
	if int(hold) > 0 and int(hold_physics) > 0: return {"error":"invalid hold"}
	hold = int(hold)
	hold_physics = int(hold_physics)
	var event: InputEvent
	var release: InputEvent
	var should_release := false
	var release_frame: Variant = null
	var accepted_frame := Engine.get_physics_frames()
	if kind == "action":
		var action: Variant = params.get("action")
		var mode: Variant = params.get("mode")
		if not action is String or action.to_utf8_buffer().size() > 256 or not InputMap.has_action(action) or mode not in ["press", "release", "press_release"]: return {"error":"invalid action"}
		var signature := "action:%s" % action
		if mode == "release":
			Input.action_release(action)
			_forget(signature)
		else:
			Input.action_press(action)
			should_release = mode == "press_release"
			if should_release:
				release_frame = _schedule_release({"kind":"action", "action":action}, signature, hold, hold_physics, accepted_frame)
			else:
				_remember({"kind":"action", "action":action}, signature)
		_input_sequence += 1
		return _receipt(accepted_frame, release_frame, Input.is_action_pressed(action))
	elif kind == "key":
		var key: Variant = params.get("keycode")
		var pressed: Variant = params.get("pressed")
		if not _bounded_integer(key, 0, 0x7fffffff) or not pressed is bool: return {"error":"invalid key"}
		event = InputEventKey.new()
		event.keycode = int(key)
		event.pressed = pressed
		should_release = pressed and (hold > 0 or hold_physics > 0)
	elif kind == "mouse_button":
		var button: Variant = params.get("button")
		var pressed: Variant = params.get("pressed")
		if not _bounded_integer(button, 1, 5) or not pressed is bool: return {"error":"invalid mouse button"}
		event = InputEventMouseButton.new()
		event.button_index = int(button)
		event.pressed = pressed
		should_release = pressed and (hold > 0 or hold_physics > 0)
	else:
		return {"error":"invalid input kind"}
	Input.parse_input_event(event)
	var signature := "%s:%s" % [kind, str(int(params.get("keycode", params.get("button", 0))))]
	if not event.pressed:
		_forget(signature)
	if should_release:
		release = event.duplicate()
		release.pressed = false
		release_frame = _schedule_release(release, signature, hold, hold_physics, accepted_frame)
	elif event.pressed:
		release = event.duplicate()
		release.pressed = false
		_remember(release, signature)
	_input_sequence += 1
	return _receipt(accepted_frame, release_frame, _event_action_state(kind, event))

func wait_physics(params: Dictionary) -> Dictionary:
	var frames: Variant = params.get("frames")
	if not _bounded_integer(frames, 1, 240): return {"error":"invalid frames"}
	frames = int(frames)
	var wait_id := _next_wait
	_next_wait += 1
	var generation := _wait_generation
	_physics_waits[wait_id] = {"target": Engine.get_physics_frames() + int(frames), "frames": frames, "ready": false}
	while generation == _wait_generation and _physics_waits.has(wait_id):
		var waiter: Dictionary = _physics_waits[wait_id]
		if waiter.ready:
			_physics_waits.erase(wait_id)
			return {"waitedFrames": int(waiter.frames), "physicsFrame": Engine.get_physics_frames(), "renderFrame": Engine.get_frames_drawn()}
		await get_tree().physics_frame
	_physics_waits.erase(wait_id)
	return {"error":"wait cancelled"}

func _receipt(accepted_frame: int, release_frame: Variant, action_state: bool) -> Dictionary:
	var result := {
		"inputSequence": _input_sequence,
		"acceptedPhysicsFrame": accepted_frame,
		"actionState": action_state,
	}
	if release_frame is int and int(release_frame) > 0:
		result["releasePhysicsFrame"] = int(release_frame)
	return result

func _event_action_state(kind: Variant, event: InputEvent) -> bool:
	if kind == "key" and event is InputEventKey:
		return Input.is_key_pressed(event.keycode)
	if kind == "mouse_button" and event is InputEventMouseButton:
		return Input.is_mouse_button_pressed(event.button_index)
	return event.pressed

func _remember(event: Variant, signature: String) -> int:
	_forget(signature)
	var id := _next_hold
	_next_hold += 1
	_held[id] = {"signature":signature, "release":event}
	return id

func _schedule_release(event: Variant, signature: String, hold_ms: int, hold_physics_frames: int, accepted_frame: int) -> Variant:
	var id := _remember(event, signature)
	if hold_physics_frames > 0:
		var release_frame := accepted_frame + hold_physics_frames
		_held[id]["releasePhysicsFrame"] = release_frame
		return release_frame
	var generation := _generation
	get_tree().create_timer(float(hold_ms) / 1000.0).timeout.connect(func():
		if generation != _generation or not _held.has(id): return
		var release: Variant = _held[id].release
		_held.erase(id)
		_release(release)
	, CONNECT_ONE_SHOT)
	return null

func _forget(signature: String) -> void:
	for id in _held.keys():
		if _held[id].signature == signature: _held.erase(id)

func release_all() -> void:
	_generation += 1
	_wait_generation += 1
	for event in _held.values(): _release(event.release)
	_held.clear()
	_physics_waits.clear()

func _release(value: Variant) -> void:
	if value is Dictionary and value.get("kind") == "action": Input.action_release(value.action)
	elif value is InputEvent: Input.parse_input_event(value)

func _bounded_integer(value: Variant, minimum: int, maximum: int) -> bool:
	return (value is int or value is float) and is_finite(float(value)) and float(value) == floor(float(value)) and value >= minimum and value <= maximum
