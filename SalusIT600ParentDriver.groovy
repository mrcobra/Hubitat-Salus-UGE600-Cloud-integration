/**
 *  Salus iT600 Cloud - Parent Driver
 *  ===================================
 *  Connects to salus-cloud-proxy.js, discovers all thermostats,
 *  and automatically creates a child device for each one.
 *
 *  INSTALLATION:
 *    1. Install BOTH drivers in Hubitat under "Drivers Code":
 *         - Salus iT600 Cloud - Parent   (this file)
 *         - Salus iT600 Cloud - Child    (SalusIT600ChildDriver.groovy)
 *    2. Create a new Virtual Device, select "Salus iT600 Cloud - Parent"
 *    3. In its Preferences set the Proxy IP and Port, save
 *    4. Click "Create Child Devices"
 *    5. The parent will create one child thermostat per device it finds
 *
 *  Version 2.1.0
 */

metadata {
    definition (name: "Salus iT600 Cloud - Parent",
                namespace: "salus",
                author: "Custom") {
        capability "Refresh"

        attribute "connectionStatus", "string"
        attribute "deviceCount",      "number"

        command "createChildDevices"
        command "deleteAllChildren"
        command "listDevices"
        command "dumpRawProperties"
    }

    preferences {
        section("Proxy") {
            input name: "proxyIp",
                  type: "text",
                  title: "Proxy PC IP Address",
                  description: "IP of the Windows PC running salus-cloud-proxy.js",
                  required: true

            input name: "proxyPort",
                  type: "number",
                  title: "Proxy Port",
                  defaultValue: 2080,
                  required: true
        }
        section("Polling") {
            input name: "refreshInterval",
                  type: "number",
                  title: "Refresh Interval (seconds)",
                  defaultValue: 60,
                  required: true
        }
        section("Child Device Filter") {
            input name: "includeOnlyThermostats",
                  type: "bool",
                  title: "Only create children for thermostats",
                  description: "Skip smart plugs, switches, sensors",
                  defaultValue: true
        }
        section("Logging") {
            input name: "logEnable",
                  type: "bool",
                  title: "Enable debug logging",
                  defaultValue: false

            input name: "txtEnable",
                  type: "bool",
                  title: "Enable info logging",
                  defaultValue: true
        }
    }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

void installed() {
    log.info "${device.displayName}: installed"
    updated()
}

void updated() {
    log.info "${device.displayName}: preferences updated"
    unschedule()
    int interval = (refreshInterval ?: 60) as int
    if (interval < 15) interval = 15
    state.pollInterval = interval
    runIn(2, "scheduledRefresh")
}

void uninstalled() {
    unschedule()
    deleteAllChildren()
}

// ---------------------------------------------------------------------------
// Refresh loop
// ---------------------------------------------------------------------------

void scheduledRefresh() {
    try {
        refresh()
    } catch (Exception e) {
        log.error "${device.displayName}: scheduled refresh failed — ${e.message}"
    }
    int interval = (state.pollInterval ?: 60) as int
    runIn(interval, "scheduledRefresh")
}

void refresh() {
    if (logEnable) log.debug "${device.displayName}: refresh"
    def result = proxyPost([cmd: "GetAllThings"])
    if (!result || result.status != "ok") {
        sendEvent(name: "connectionStatus", value: "offline")
        return
    }
    sendEvent(name: "connectionStatus", value: "online")

    def things = result.things ?: []
    sendEvent(name: "deviceCount", value: things.size())

    // Update every existing child with its latest data
    things.each { thing ->
        def child = getChildDevice(childDni(thing.id))
        if (child) {
            updateChild(child, thing)
        }
    }
}

// ---------------------------------------------------------------------------
// Child device management
// ---------------------------------------------------------------------------

void createChildDevices() {
    def result = proxyPost([cmd: "GetAllThings"])
    if (!result || !result.things) {
        log.warn "${device.displayName}: no devices returned — is the proxy running?"
        return
    }

    int created = 0
    int skipped = 0
    result.things.each { thing ->
        // Filter: only thermostats by default
        boolean isThermostat = (thing?.properties?.LocalTemperature != null) ||
                                (thing?.model?.toUpperCase()?.contains("SQ610")) ||
                                (thing?.model?.toUpperCase()?.contains("IT600TH")) ||
                                (thing?.model?.toUpperCase()?.contains("FC600"))

        if (includeOnlyThermostats != false && !isThermostat) {
            if (logEnable) log.debug "  skipping non-thermostat: ${thing.name} (${thing.model})"
            skipped++
            return
        }

        String dni = childDni(thing.id)
        def child = getChildDevice(dni)
        if (!child) {
            try {
                child = addChildDevice(
                    "salus",
                    "Salus iT600 Cloud - Child",
                    dni,
                    [
                        name       : "Salus ${thing.name}",
                        label      : thing.name ?: "Salus Thermostat",
                        isComponent: false
                    ]
                )
                log.info "${device.displayName}: created child '${thing.name}' (id=${thing.id})"
                created++
            } catch (Exception e) {
                log.error "${device.displayName}: failed to create child for ${thing.name}: ${e.message}"
            }
        }
        if (child) {
            updateChild(child, thing)
        }
    }

    log.info "${device.displayName}: createChildDevices done. Created=${created}, Skipped=${skipped}, Total things=${result.things.size()}"
}

void deleteAllChildren() {
    getChildDevices().each { child ->
        try {
            deleteChildDevice(child.deviceNetworkId)
            log.info "${device.displayName}: deleted child ${child.displayName}"
        } catch (Exception e) {
            log.warn "Cannot delete ${child.displayName}: ${e.message}"
        }
    }
}

void listDevices() {
    def result = proxyPost([cmd: "GetAllThings"])
    if (!result || !result.things) {
        log.warn "No devices returned — is the proxy running?"
        return
    }
    log.info "=== Salus devices (${result.things.size()}) ==="
    result.things.each { t ->
        def isT = (t?.properties?.LocalTemperature != null) ? " [thermostat]" : ""
        log.info "  id=${t.id}  name=${t.name}  model=${t.model}${isT}"
    }
}

void dumpRawProperties() {
    def result = proxyPost([cmd: "GetAllThings"])
    if (!result || !result.things) {
        log.warn "No devices returned"
        return
    }
    log.info "=== RAW shadow properties (all keys Salus returns for each device) ==="
    result.things.each { t ->
        log.info "---- ${t.name} (${t.model}) ----"
        if (t.raw) {
            t.raw.each { k, v ->
                log.info "  ${k} = ${v}"
            }
        } else {
            log.info "  (no raw data)"
        }
    }
    log.info "=== end raw dump ==="
}

private String childDni(String deviceId) {
    return "salus-${deviceId}"
}

private void updateChild(child, thing) {
    def p = thing.properties ?: [:]

    // Store thing ID and shadow index on the child so its commands can use them
    child.updateDataValue("deviceId",    "${thing.id}")
    child.updateDataValue("deviceCode",  "${thing.device_code}")
    child.updateDataValue("shadowIndex", "${thing.shadow_index}")

    if (p.LocalTemperature != null) {
        def t = (p.LocalTemperature as Double) / 100.0
        child.sendEvent(name: "temperature", value: t, unit: "°C")
    }
    if (p.HeatingSetpoint != null) {
        def s = (p.HeatingSetpoint as Double) / 100.0
        child.sendEvent(name: "heatingSetpoint",    value: s, unit: "°C")
        child.sendEvent(name: "thermostatSetpoint", value: s, unit: "°C")
    }
    if (p.LocalHumidity != null) {
        child.sendEvent(name: "humidity", value: p.LocalHumidity, unit: "%")
    }
    if (p.BatteryLevel != null) {
        // Salus reports battery on a 0-4 scale (0=empty, 4=full)
        def lvl = p.BatteryLevel as int
        def pct = Math.min(100, Math.max(0, (lvl * 25)))
        child.sendEvent(name: "battery", value: pct, unit: "%")
    }
    if (p.RunningState != null) {
        def running = (p.RunningState as int) != 0
        child.sendEvent(name: "thermostatOperatingState", value: running ? "heating" : "idle")
    }
    if (p.HoldType != null) {
        def ht = p.HoldType as int
        def htName = ht == 0  ? "schedule" : ht == 2 ? "manual" : ht == 7 ? "away" : "unknown(${ht})"
        child.sendEvent(name: "holdType", value: htName)
    }
    if (p.SystemMode != null) {
        def mode = p.SystemMode as int
        def modeName = mode == 0 ? "off" : "heat"
        child.sendEvent(name: "thermostatMode", value: modeName)
    } else {
        child.sendEvent(name: "thermostatMode", value: "heat")
    }

    if (txtEnable) {
        def tempC = p.LocalTemperature != null ? (p.LocalTemperature as Double) / 100.0 : null
        def spC   = p.HeatingSetpoint  != null ? (p.HeatingSetpoint  as Double) / 100.0 : null
        log.info "${child.displayName}: temp=${tempC}°C setpoint=${spC}°C"
    }
}

// ---------------------------------------------------------------------------
// Called by child devices when user issues a command from the child UI
// ---------------------------------------------------------------------------

def componentRefresh(child) {
    refresh()
}

def componentSetHeatingSetpoint(child, temperature) {
    String id = child.getDataValue("deviceId")
    if (!id) { log.error "Child ${child.displayName} has no deviceId"; return }
    proxyPost([cmd: "SetHeatingSetpoint", deviceId: id, value: temperature])
    runIn(3, "refresh")
}

def componentSetThermostatMode(child, String mode) {
    String id = child.getDataValue("deviceId")
    if (!id) return
    int m = 4
    switch (mode.toLowerCase()) {
        case "off":  m = 0; break
        case "heat": m = 4; break
        default:     m = 4
    }
    proxyPost([cmd: "SetSystemMode", deviceId: id, value: m])
    runIn(3, "refresh")
}

def componentSetHoldType(child, int mode) {
    String id = child.getDataValue("deviceId")
    if (!id) return
    proxyPost([cmd: "SetHoldType", deviceId: id, value: mode])
    runIn(3, "refresh")
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

private Map proxyPost(Map payload) {
    String ip   = (proxyIp   ?: "").trim()
    int    port = (proxyPort ?: 2080) as int
    if (!ip) {
        log.error "${device.displayName}: Proxy IP not configured"
        return null
    }

    String url  = "http://${ip}:${port}"
    String body = groovy.json.JsonOutput.toJson(payload)

    if (logEnable) log.debug "${device.displayName}: POST ${url} body=${body}"

    def result = null
    try {
        httpPost([
            uri    : url,
            headers: ["Content-Type": "application/json"],
            body   : body,
            timeout: 30
        ]) { resp ->
            if (resp.status == 200) {
                result = resp.data
            } else {
                log.error "${device.displayName}: proxy HTTP ${resp.status}"
            }
        }
    } catch (Exception e) {
        log.error "${device.displayName}: cannot reach proxy at ${url} — ${e.message}"
    }
    return result
}
