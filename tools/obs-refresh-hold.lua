-- Local OBS action for the isolated Cosy scene collection only.
-- OBS browser source: obs-browser-plugin.cpp / "refreshnocache" -> Refresh().
-- https://github.com/obsproject/obs-browser/blob/master/obs-browser-plugin.cpp
-- https://docs.obsproject.com/reference-properties#c.obs_property_button_clicked
local obs = obslua
local collection_name = "Cosy 浏览器合成（隔离）"
local scene_name = "场景"
local browser_name = "浏览器"
local cover_name = "刷新占位"
local ready_file = ""
local hold_ms = 5000
local hotkey_id = obs.OBS_INVALID_HOTKEY_ID
local active = nil

local function default_ready_file()
    local base = script_path()
    if base == nil or base == "" then return "" end
    return base .. "../runtime/cosy-candidate/stage-ready"
end

local function read_ready_token(path)
    if path == nil or path == "" then return "" end
    local handle = io.open(path, "r")
    if handle == nil then return "" end
    local content = handle:read("*l") or ""
    handle:close()
    return content
end

local function log_error(message)
    obs.script_log(obs.LOG_ERROR, "刷新（保画面）: " .. message)
end

local function finish()
    local state = active
    active = nil
    if state == nil then return end
    pcall(obs.obs_sceneitem_set_visible, state.cover, false)
    pcall(obs.obs_properties_destroy, state.properties)
    pcall(obs.obs_source_release, state.source)
    pcall(obs.obs_sceneitem_release, state.browser)
    pcall(obs.obs_sceneitem_release, state.cover)
    pcall(obs.obs_source_release, state.scene_source)
end

local function reject(scene_source, message)
    obs.obs_source_release(scene_source)
    log_error(message)
end

local function start_refresh()
    if active ~= nil then return end
    if collection_name ~= "" and obs.obs_frontend_get_current_scene_collection() ~= collection_name then
        log_error("仅允许场景集合「" .. collection_name .. "」")
        return
    end
    if obs.obs_property_button_clicked == nil then
        log_error("当前 OBS Lua 未暴露 obs_property_button_clicked；未执行刷新")
        return
    end
    local scene_source = obs.obs_frontend_get_current_scene()
    if scene_source == nil then log_error("没有当前场景"); return end
    if obs.obs_source_get_name(scene_source) ~= scene_name then
        reject(scene_source, "当前场景必须是「" .. scene_name .. "」")
        return
    end
    local scene = obs.obs_scene_from_source(scene_source)
    local browser = obs.obs_scene_find_source(scene, browser_name)
    local cover = obs.obs_scene_find_source(scene, cover_name)
    if browser == nil or cover == nil then
        reject(scene_source, "指定浏览器和静帧必须直接位于同一场景内")
        return
    end
    local source = obs.obs_sceneitem_get_source(browser)
    if obs.obs_source_get_unversioned_id(source) ~= "browser_source" or
       obs.obs_source_get_unversioned_id(obs.obs_sceneitem_get_source(cover)) ~= "image_source" then
        reject(scene_source, "源类型必须分别是浏览器和图像")
        return
    end
    if not obs.obs_sceneitem_visible(browser) or obs.obs_sceneitem_visible(cover) then
        reject(scene_source, "先显示浏览器，并隐藏刷新占位")
        return
    end
    if obs.obs_sceneitem_get_order_position(cover) <= obs.obs_sceneitem_get_order_position(browser) then
        reject(scene_source, "把刷新占位移到浏览器上方，再触发")
        return
    end
    local properties = obs.obs_source_properties(source)
    if properties == nil then reject(scene_source, "无法取得浏览器属性"); return end
    local button = obs.obs_properties_get(properties, "refreshnocache")
    if button == nil then
        obs.obs_properties_destroy(properties)
        reject(scene_source, "浏览器没有 refreshnocache 按钮")
        return
    end
    obs.obs_source_addref(source)
    obs.obs_sceneitem_addref(browser)
    obs.obs_sceneitem_addref(cover)
    active = { scene_source = scene_source, browser = browser, cover = cover,
        source = source, properties = properties, button = button,
        started = obs.os_gettime_ns(), frames = 0, refreshed = false, hold_ms = hold_ms,
        ready_file = ready_file, baseline_token = read_ready_token(ready_file),
        last_poll = 0, ready_seen_at = 0 }
    local ok, message = pcall(obs.obs_sceneitem_set_visible, cover, true)
    if not ok or message == false then finish(); log_error("无法显示静帧: " .. tostring(message)) end
end

function script_tick(seconds)
    if active == nil then return end
    -- Removed scene items are external OBS state; never refresh a detached item.
    if obs.obs_sceneitem_get_scene(active.browser) == nil or obs.obs_sceneitem_get_scene(active.cover) == nil then
        finish()
        log_error("场景源已移除，已取消")
        return
    end
    local now = obs.os_gettime_ns()
    if not active.refreshed then
        active.frames = active.frames + 1
        if active.frames < 2 or now - active.started < 60000000 then return end
        active.baseline_token = read_ready_token(active.ready_file)
        local ok, message = pcall(obs.obs_property_button_clicked, active.button, active.source)
        if not ok then finish(); log_error(tostring(message)); return end
        active.refreshed = true
        active.started = obs.os_gettime_ns()
        active.last_poll = active.started
        obs.script_log(obs.LOG_INFO, "刷新（保画面）: 原生刷新已提交，等待首帧就绪（兜底上限 " .. active.hold_ms .. " ms）")
    else
        if active.ready_seen_at > 0 then
            -- Wait 50 ms after stage-ready so CEF presents the freshly drawn frame to OBS.
            if now - active.ready_seen_at >= 50000000 then
                local elapsed_ms = math.floor((now - active.started) / 1000000)
                finish()
                obs.script_log(obs.LOG_INFO, "刷新（保画面）: 首帧就绪，提前撤下静帧（耗时 " .. elapsed_ms .. " ms）")
            end
            return
        end
        if active.ready_file ~= "" and now - active.last_poll >= 40000000 then
            active.last_poll = now
            local token = read_ready_token(active.ready_file)
            if token ~= "" and token ~= active.baseline_token then
                active.ready_seen_at = now
                return
            end
        end
        if now - active.started >= active.hold_ms * 1000000 then
            finish()
            obs.script_log(obs.LOG_INFO, "刷新（保画面）: 达到保持上限，静帧已撤下")
        end
    end
end

local function on_hotkey(pressed)
    if pressed then start_refresh() end
end

local function on_button(properties, property)
    start_refresh()
    return false
end

local function on_frontend_event(event)
    if active ~= nil and (event == obs.OBS_FRONTEND_EVENT_SCENE_CHANGED or
        event == obs.OBS_FRONTEND_EVENT_SCENE_COLLECTION_CHANGING or
        event == obs.OBS_FRONTEND_EVENT_EXIT) then finish() end
end

function script_description()
    return "刷新（保画面）\n仅限「" .. collection_name .. "」。\n" ..
        "把无字幕静帧「刷新占位」放在浏览器上方，默认隐藏。\n" ..
        "动作：先盖静帧，等待至少 60 ms / 两帧，再执行原生刷新，保持指定毫秒后撤下。\n" ..
        "在 设置 → 热键 绑定「刷新（保画面）」，建议 Ctrl+Alt+R。"
end

function script_defaults(settings)
    obs.obs_data_set_default_string(settings, "collection", "Cosy 浏览器合成（隔离）")
    obs.obs_data_set_default_string(settings, "scene", "场景")
    obs.obs_data_set_default_string(settings, "browser", "浏览器")
    obs.obs_data_set_default_string(settings, "cover", "刷新占位")
    obs.obs_data_set_default_string(settings, "ready_file", default_ready_file())
    obs.obs_data_set_default_int(settings, "hold_ms", 5000)
end

function script_properties()
    local properties = obs.obs_properties_create()
    obs.obs_properties_add_text(properties, "collection", "限定场景集合（留空不限）", obs.OBS_TEXT_DEFAULT)
    obs.obs_properties_add_text(properties, "scene", "场景名", obs.OBS_TEXT_DEFAULT)
    obs.obs_properties_add_text(properties, "browser", "浏览器源名", obs.OBS_TEXT_DEFAULT)
    obs.obs_properties_add_text(properties, "cover", "静帧图像源名", obs.OBS_TEXT_DEFAULT)
    obs.obs_properties_add_path(properties, "ready_file", "首帧就绪标记文件（留空按固定时长）", obs.OBS_PATH_FILE, "All Files (*.*)", nil)
    obs.obs_properties_add_int(properties, "hold_ms", "静帧兜底上限（ms）", 500, 15000, 100)
    obs.obs_properties_add_button(properties, "refresh", "刷新（保画面）", on_button)
    return properties
end

function script_update(settings)
    if active ~= nil then finish() end
    collection_name = obs.obs_data_get_string(settings, "collection")
    scene_name = obs.obs_data_get_string(settings, "scene")
    browser_name = obs.obs_data_get_string(settings, "browser")
    cover_name = obs.obs_data_get_string(settings, "cover")
    ready_file = obs.obs_data_get_string(settings, "ready_file")
    hold_ms = obs.obs_data_get_int(settings, "hold_ms")
end

function script_load(settings)
    hotkey_id = obs.obs_hotkey_register_frontend("cosy.refresh_hold", "刷新（保画面）", on_hotkey)
    local hotkeys = obs.obs_data_get_array(settings, "refresh_hold_hotkey")
    obs.obs_hotkey_load(hotkey_id, hotkeys)
    obs.obs_data_array_release(hotkeys)
    obs.obs_frontend_add_event_callback(on_frontend_event)
end

function script_save(settings)
    local hotkeys = obs.obs_hotkey_save(hotkey_id)
    obs.obs_data_set_array(settings, "refresh_hold_hotkey", hotkeys)
    obs.obs_data_array_release(hotkeys)
end

function script_unload()
    if active ~= nil then finish() end
    obs.obs_frontend_remove_event_callback(on_frontend_event)
    obs.obs_hotkey_unregister(on_hotkey)
end
