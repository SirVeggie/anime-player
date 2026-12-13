-- Evaluated in the current Hyprland session. No changes to the user's config files.
-- window.drag needs the compositor's button-press context, so arm a binding on
-- hover instead of trying to dispatch it from an IPC request after button-down.
local pid = @PID@
local key = "anime_player_drag_" .. pid
local enabled = @ENABLED@
local state = _G[key]
if state then
    state.enabled = enabled
    state.bind:set_enabled(enabled or state.held)
    return
end
if not enabled then return end

state = { enabled = true, held = false }
local function restore()
    state.held = false
    if state.threshold then
        if hl.get_config("binds.drag_threshold") == 4 then
            hl.config({ binds = { drag_threshold = state.threshold } })
        end
        state.threshold = nil
    end
end

state.bind = hl.bind("mouse:272", function()
    if state.held then
        -- Hyprland consumes the release when ending a drag. Pair the press
        -- forwarded by non_consuming with its release, including simple clicks.
        restore()
        state.bind:set_enabled(state.enabled)
        hl.dispatch(hl.dsp.pass({ window = "pid:" .. pid }))
        return
    end
    local w = hl.get_active_window()
    local p = hl.get_cursor_pos()
    if not state.enabled or not w or w.pid ~= pid or w.fullscreen ~= 0 or not p then return end
    if p.x < w.at.x or p.x >= w.at.x + w.size.x or p.y < w.at.y or p.y >= w.at.y + w.size.y then return end
    -- At threshold zero even an unmoved click immediately detaches a tile.
    if not w.floating and hl.get_config("binds.drag_threshold") == 0 then
        state.threshold = 0
        hl.config({ binds = { drag_threshold = 4 } })
    end
    state.held = true
    hl.dispatch(hl.dsp.window.drag())
end, { non_consuming = true, description = "Anime Player drag" })

state.close = hl.on("window.close", function(w)
    if w.pid ~= pid or w.class ~= "anime-player" then return end
    restore()
    state.bind:unbind()
    state.close:remove()
    _G[key] = nil
end)
_G[key] = state
