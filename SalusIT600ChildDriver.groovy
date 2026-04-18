/**
 *  Salus iT600 Cloud - Child Thermostat Driver
 *  =============================================
 *  Represents a single Salus thermostat. All communication with the
 *  Salus cloud is handled by its parent (Salus iT600 Cloud - Parent).
 *
 *  Version 2.1.0
 */

metadata {
    definition (name: "Salus iT600 Cloud - Child",
                namespace: "salus",
                author: "Custom") {
        capability "Thermostat"
        capability "TemperatureMeasurement"
        capability "RelativeHumidityMeasurement"
        capability "Refresh"
        capability "Sensor"
        capability "Actuator"
        capability "Battery"

        attribute "holdType", "string"

        command "setHoldSchedule"
        command "setHoldManual"
        command "setHoldAway"
    }
}

// ---------------------------------------------------------------------------
// Forwarders — delegate all work to the parent driver
// ---------------------------------------------------------------------------

void refresh() {
    parent?.componentRefresh(device)
}

void setHeatingSetpoint(Number temperature) {
    log.info "${device.displayName}: setHeatingSetpoint(${temperature})"
    parent?.componentSetHeatingSetpoint(device, temperature)
}

void setCoolingSetpoint(Number temperature) {
    log.warn "${device.displayName}: cooling not supported (heat-only thermostat)"
}

void setThermostatMode(String mode) {
    log.info "${device.displayName}: setThermostatMode(${mode})"
    parent?.componentSetThermostatMode(device, mode)
}

void heat()          { setThermostatMode("heat") }
void cool()          { log.warn "${device.displayName}: cool not supported" }
void auto()          { setThermostatMode("heat") }
void off()           { setThermostatMode("off") }
void emergencyHeat() { heat() }

void fanOn()         { }
void fanAuto()       { }
void fanCirculate()  { }
void setThermostatFanMode(String mode) { }
void setSchedule(sched) { }

void setHoldSchedule() {
    log.info "${device.displayName}: setHold(schedule)"
    parent?.componentSetHoldType(device, 0)
}

void setHoldManual() {
    log.info "${device.displayName}: setHold(manual)"
    parent?.componentSetHoldType(device, 2)
}

void setHoldAway() {
    log.info "${device.displayName}: setHold(away)"
    parent?.componentSetHoldType(device, 7)
}
