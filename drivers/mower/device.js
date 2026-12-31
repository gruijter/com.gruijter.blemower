/*
 * com.gruijter.blemower device.js
 *
 * Copyright (c) 2026 Robin de Gruijter (gruijter@hotmail.com)
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

'use strict';

const Homey = require('homey');
const {
  SCHEDULE_SETTING_KEYS,
  SCHEDULE_WRITE_GRACE_MS,
  parseTimeToMinutes,
  minutesToHHMM,
  buildWeekTasksFromSettings,
  scheduleTasksToWeekFields,
  normalizeTasks,
} = require('../../lib/schedule');
const DeviceMigrator = require('../../lib/DeviceMigrator');

// Status fields that show whether the bridge knows a command, see assertFieldSupported().
// Commands without such a field (MOW, PARK, PAUSE, RESET_BLADE_USAGE, GENERATE_LOOP_SIGNAL)
// are not guarded.
const FEATURE_STATUS_FIELDS = [
  'ecoMode',
  'garageEnabled',
  'radarEnabled',
  'frostSensorEnabled',
  'sensorControlEnabled',
  'sensorControlSensitivity',
  'drivePastWire',
  'reversingDistance',
  'spotCuttingState',
  'customMowDuration',
  'ScheduleTasks',
];

// Mowers report 0 for an unset time, which bridges before v1.6.0 forwarded as 1970-01-01.
const NO_VALUE_BEFORE_MS = Date.UTC(2000, 0, 1);

// Backoff after a failed connection attempt: a rebooting broker can be away for minutes.
const RETRY_MIN_MS = 10 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;

// Before v1.8.0 the bridge sent frostSensorEnabled for every mower, so it says nothing about
// frost support. One failed read drops the field for one poll, hence several polls in a row.
const FROST_BRIDGE_MIN_VERSION = '1.8.0';
const FROST_MISSING_POLLS = 5;

// Bridge v1.8.4+ publishes every minute. Older ones only per poll (MOWER_POLL, default 60 s).
const BRIDGE_SILENT_MS = 10 * 60 * 1000;

const COLLISION_ALARM_MS = 10 * 1000;
// Largest believable increase of a mower counter between two status updates.
const MAX_STEP_COLLISIONS = 100;
const MAX_STEP_CYCLES = 20;
const MAX_STEP_RUNNING_SECONDS = 7 * 24 * 3600;
// The running time is restored from a capability in hours with 1 decimal, up to 180 s off.
const RUNNING_ROUNDING_SECONDS = 180;

const ERROR_STATES = ['ERROR', 'FATAL_ERROR'];
const CONNECTION_SETTING_KEYS = ['host', 'port', 'username', 'password', 'topic'];

// First bridge version that checks for its own updates (LatestVersion/UpdateAvailable).
// An older bridge can't tell which version is newest, so the app only says there is one.
const UPDATE_CHECK_BRIDGE_MIN_VERSION = '1.8.0';

// Numeric compare of dotted versions, e.g. '1.10.0' > '1.8.0'.
const compareVersions = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
};

const isRealError = (error) => !!error && !['UNKNOWN', 'NO_ERROR', 'NONE'].includes(error);

const isPlausibleCounter = (value, last, maxStep, slack = 0) => last === undefined
  || (value >= last - slack && value <= last + maxStep);

module.exports = class MyDevice extends Homey.Device {

  /**
   * onInit is called when the device is initialized, and again on every restartDevice().
   */
  async onInit() {
    // A newer restart (changed settings) or a delete makes this run obsolete.
    const run = this.restartRun || 0;
    try {
      this.log('MyDevice has been initialized:', this.getName());
      this.applySettings(this.getSettings());
      this.bridgeOnline = undefined;
      this.mowerOnline = undefined;
      // Stored, so an app restart does not trust the retained 'online' of a dead bridge.
      this.bridgeSilent = !!this.getStoreValue('bridgeSilent');
      // Bridge update notices are posted once per (re)start of the device.
      this.notifiedBridgeVersion = null;
      this.notifiedOldBridge = false;
      this.frostMissingPolls = 0;
      this.seenStatusFields = new Set(this.getStoreValue('seenStatusFields') || []);

      await this.migrate();

      // Before connecting: the retained status arrives while connectMQTT() still runs.
      this.restoreLastValues();

      await this.connectMQTT(run);
      if (this.isObsolete(run)) return;
      this.registerListeners();
      this.registerFrostListener();

      this.restarting = false;
      this.retryDelayMs = RETRY_MIN_MS;
      this.updateAvailability();
    } catch (error) {
      if (this.isObsolete(run)) return;
      this.error(error);
      this.restarting = false;
      const delay = this.retryDelayMs || RETRY_MIN_MS;
      this.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS);
      this.restartDevice(delay).catch((err) => this.error(err));
    }
  }

  isObsolete(run) {
    return this.stopped || run !== (this.restartRun || 0);
  }

  /**
   * Keeps a writable copy: the SDK freezes its settings objects.
   */
  applySettings(settings) {
    this.settings = { ...settings };
    this.statusTopic = `${this.settings.topic}/status`;
    this.commandTopic = `${this.settings.topic}/command`;
  }

  /**
   * Seeds the change detection from the capabilities, so an app restart fires no flows.
   */
  restoreLastValues() {
    const numberOrUndefined = (cap) => {
      const value = this.getCapabilityValue(cap);
      return typeof value === 'number' ? value : undefined;
    };
    this._mowPending = !!this.getCapabilityValue('mower_mow_pending');
    this._lastMowerState = this._lastMowerState || this.getCapabilityValue('mower_state');
    this._lastError = this._lastError || this.getCapabilityValue('mower_error');

    this.suspectCounters = {};
    this.lastCollisions = numberOrUndefined('mower_collisions');
    this.lastChargingCycles = numberOrUndefined('mower_charging_cycles');
    const runningHours = numberOrUndefined('mower_running_time');
    this.lastRunningTimeSeconds = runningHours === undefined ? undefined : runningHours * 3600;
  }

  /**
   * onAdded is called when the user adds the device, called just after pairing.
   */
  onAdded() {
    this.log('MyDevice has been added');
  }

  /**
   * onSettings is called when the user updates the device's settings. Throwing blocks the
   * save. The SDK refuses setSettings() until this has returned.
   */
  async onSettings({ newSettings, changedKeys }) {
    this.log('MyDevice settings were changed:', changedKeys);

    const commands = [];
    if (changedKeys.includes('mow_duration')) {
      this.assertFieldSupported('customMowDuration');
      commands.push(`MOW_DURATION ${Math.round(newSettings.mow_duration * 60)}`);
    }
    if (changedKeys.includes('drive_past_wire')) {
      this.assertFieldSupported('drivePastWire');
      commands.push(`DRIVE_PAST_WIRE ${newSettings.drive_past_wire}`);
    }
    if (changedKeys.includes('reversing_distance')) {
      this.assertFieldSupported('reversingDistance');
      commands.push(`REVERSING_DISTANCE ${newSettings.reversing_distance}`);
    }

    let tasks = null;
    if (changedKeys.some((key) => SCHEDULE_SETTING_KEYS.includes(key))) {
      this.assertFieldSupported('ScheduleTasks');
      try {
        tasks = buildWeekTasksFromSettings(newSettings);
      } catch (err) {
        throw new Error(this.homey.__('errors.invalidTimeRange', { range: err.range }));
      }
    }

    for (const command of commands) await this.sendCommand(command);
    if (tasks) await this.sendWeekSchedule(tasks);

    this.applySettings(newSettings);

    if (changedKeys.some((key) => CONNECTION_SETTING_KEYS.includes(key))) {
      this.log('Connection settings changed, restarting connection...');
      this.retryDelayMs = RETRY_MIN_MS;
      this.restartDevice(1000, true).catch((err) => this.error(err));
    }
  }

  /**
   * Throws if the bridge has never sent the given status field: it is then too old for the
   * command, and would ignore it without any answer.
   */
  assertFieldSupported(field) {
    if (!this.seenStatusFields.has(field)) {
      throw new Error(this.homey.__('device.notSupportedByBridge'));
    }
  }

  /**
   * Filters single misreadings out of a mower counter. A jump up or down is accepted when the
   * next live status confirms it. A retained status can't confirm: it may be the same reading.
   */
  acceptCounter(field, value, plausible, maxStep, retained) {
    const suspect = this.suspectCounters[field];
    const confirmed = !retained && suspect !== undefined && value >= suspect && value <= suspect + maxStep;
    if (plausible || confirmed) {
      delete this.suspectCounters[field];
      return true;
    }
    this.suspectCounters[field] = value;
    return false;
  }

  /**
   * Handles the retained <topic>/bridge payload, e.g.
   * {"Version": "1.7.1", "LatestVersion": "1.8.0", "UpdateAvailable": true}.
   * Published by bridge v1.7.0+, LatestVersion/UpdateAvailable by v1.8.0+.
   */
  handleBridgeInfo(info) {
    if (!info || typeof info !== 'object') return;

    const version = info.Version ? String(info.Version) : null;
    if (version && this.settings.bridge_version !== version) {
      this.log(`Bridge version changed from ${this.settings.bridge_version} to ${version}`);
      this.setSetting('bridge_version', version);
      // A bridge upgrade can also drop status fields, so learn them again.
      this.seenStatusFields.clear();
      this.setStoreValue('seenStatusFields', [])
        .catch((err) => this.error('Failed to persist seenStatusFields:', err));
    }

    const latest = info.LatestVersion ? String(info.LatestVersion) : null;
    if (info.UpdateAvailable === true && latest && this.notifiedBridgeVersion !== latest) {
      this.notifiedBridgeVersion = latest;
      this.log('Bridge update available:', latest);
      const excerpt = this.homey.__('device.bridgeUpdateAvailable', { version: latest });
      this.homey.notifications.createNotification({ excerpt }).catch((err) => this.error(err));
    }
  }

  /**
   * Posts a generic update notice to the timeline for a bridge too old to check for its
   * own updates, once per (re)start of the device. BridgeVersion is in every status from
   * v1.7.0; a status without it comes from an even older bridge.
   */
  checkOldBridge(data) {
    if (this.notifiedOldBridge) return;
    if (data.BridgeVersion && compareVersions(data.BridgeVersion, UPDATE_CHECK_BRIDGE_MIN_VERSION) >= 0) return;
    this.notifiedOldBridge = true;
    this.log('Bridge is too old to check for updates:', data.BridgeVersion || '< 1.7.0');
    const excerpt = this.homey.__('device.bridgeUpdateRequired');
    this.homey.notifications.createNotification({ excerpt }).catch((err) => this.error(err));
  }

  /**
   * Removes mower_frost_protection from a mower that has no frost sensor, and puts it
   * back if the mower turns out to report one after all. Decided per live status from a
   * v1.8.0+ bridge, see FROST_BRIDGE_MIN_VERSION.
   */
  updateFrostSupport(data, retained) {
    if (retained || !data.BridgeVersion) return;
    if (compareVersions(data.BridgeVersion, FROST_BRIDGE_MIN_VERSION) < 0) return;

    const cap = 'mower_frost_protection';
    const unsupported = this.getStoreValue('unsupportedCapabilities') || [];
    const markedUnsupported = unsupported.includes(cap);

    if (data.frostSensorEnabled !== undefined) {
      this.frostMissingPolls = 0;
      if (!markedUnsupported) return;
      this.log('Mower reports a frost sensor after all, adding frost protection back');
      this.setStoreValue('unsupportedCapabilities', unsupported.filter((c) => c !== cap))
        .then(() => this.migrate())
        .then(() => {
          this.registerFrostListener();
          this.updateAvailability();
        })
        .catch((err) => this.error(err));
      return;
    }

    if (markedUnsupported) return;
    this.frostMissingPolls += 1;
    if (this.frostMissingPolls < FROST_MISSING_POLLS) return;

    this.log(`No frost sensor reported in ${this.frostMissingPolls} polls, removing frost protection`);
    this.seenStatusFields.delete('frostSensorEnabled');
    this.setStoreValue('seenStatusFields', [...this.seenStatusFields])
      .catch((err) => this.error('Failed to persist seenStatusFields:', err));
    this.setStoreValue('unsupportedCapabilities', [...unsupported, cap])
      .then(() => (this.hasCapability(cap) ? this.removeCapability(cap) : null))
      .catch((err) => this.error(err));
  }

  /**
   * onDeleted is called when the user deleted the device.
   */
  onDeleted() {
    this.log('MyDevice has been deleted');
    this.stop().catch((err) => this.error(err));
  }

  /**
   * onUninit is called when the device is unloaded.
   */
  async onUninit() {
    this.log('MyDevice has been uninitialized');
    await this.stop();
  }

  async stop() {
    this.stopped = true;
    this.homey.clearTimeout(this.restartTimer);
    this.homey.clearTimeout(this.collisionTimer);
    await this.endClient();
  }

  /**
   * Retained topics can say 'online' forever, e.g. after a power failure of the bridge.
   * So the bridge only counts as online while it keeps publishing.
   */
  startSilenceTimer() {
    this.homey.clearTimeout(this.silenceTimer);
    this.silenceTimer = this.homey.setTimeout(() => {
      // Without a broker connection the silence says nothing about the bridge.
      if (this.client && this.client.connected) this.setBridgeSilent(true);
    }, BRIDGE_SILENT_MS);
  }

  setBridgeSilent(silent) {
    if (this.stopped || this.bridgeSilent === silent) return;
    this.bridgeSilent = silent;
    this.log(silent ? 'No messages from the bridge, marking it offline' : 'Bridge is publishing again');
    this.setStoreValue('bridgeSilent', silent).catch((err) => this.error(err));
    this.updateAvailability();
  }

  async endClient() {
    this.homey.clearTimeout(this.silenceTimer);
    const { client } = this;
    if (!client) return;
    this.client = null;
    await client.endAsync().catch((err) => this.error('Error ending MQTT client:', err));
  }

  /**
   * Restarts the connection with a delay. With force it replaces a restart that is already
   * waiting or connecting.
   */
  async restartDevice(delay = 5000, force = false) {
    if (this.stopped || (this.restarting && !force)) return;
    this.restarting = true;
    this.restartRun = (this.restartRun || 0) + 1;
    const run = this.restartRun;
    this.homey.clearTimeout(this.restartTimer);

    await this.endClient();
    if (this.isObsolete(run)) return;
    this.updateAvailability();

    this.log(`Device will restart connection in ${delay / 1000} seconds`);
    this.restartTimer = this.homey.setTimeout(() => {
      this.onInit().catch((error) => this.error('Error in onInit during restart:', error));
    }, delay);
  }

  /**
   * Connects to the MQTT broker and sets up event handlers
   */
  async connectMQTT(run) {
    try {
      if (!this.settings.host) throw new Error('No MQTT server configured');
      await this.endClient();

      const handleMessage = async (topic, message, packet) => {
        try {
          const payloadStr = message.toString().trim();

          // 'offline' on the availability topic can come from the broker (last will).
          const isLastWill = topic === `${this.settings.topic}/availability` && payloadStr !== 'online';
          if (!(packet && packet.retain) && !isLastWill) {
            this.startSilenceTimer();
            this.setBridgeSilent(false);
          }

          if (topic === `${this.settings.topic}/availability`) {
            const online = payloadStr === 'online';
            // Repeated every minute by bridge v1.8.4+.
            if (this.bridgeOnline === online) return;
            this.bridgeOnline = online;
            this.log(`Bridge availability updated: ${payloadStr}`);
            this.updateAvailability();
            return;
          }

          if (topic === `${this.settings.topic}/mower`) {
            this.mowerOnline = payloadStr === 'online';
            this.log(`Mower connectivity updated: ${payloadStr}`);
            this.updateAvailability();
            return;
          }

          if (topic === `${this.settings.topic}/bridge`) {
            this.handleBridgeInfo(JSON.parse(payloadStr));
            return;
          }

          if (topic !== this.statusTopic) return;

          this.log('Received status update:', payloadStr);
          const data = JSON.parse(payloadStr);

          FEATURE_STATUS_FIELDS.forEach((field) => {
            if (data[field] !== undefined && !this.seenStatusFields.has(field)) {
              this.seenStatusFields.add(field);
              this.setStoreValue('seenStatusFields', [...this.seenStatusFields])
                .catch((err) => this.error('Failed to persist seenStatusFields:', err));
            }
          });
          const retained = !!(packet && packet.retain);
          this.updateFrostSupport(data, retained);
          this.checkOldBridge(data);

          // The bridge forgets the mow duration on a restart, so the Homey setting leads.
          if (data.customMowDuration !== undefined && !retained) {
            const bridgeSeconds = parseInt(data.customMowDuration, 10);
            const wantedSeconds = Math.round(Number(this.settings.mow_duration) * 60);
            if (!Number.isNaN(bridgeSeconds) && wantedSeconds > 0 && bridgeSeconds !== wantedSeconds) {
              this.sendCommand(`MOW_DURATION ${wantedSeconds}`)
                .catch((err) => this.error('Failed to resend mow duration:', err));
            }
          }

          if (data.Battery !== undefined) {
            const batteryVal = Number(data.Battery);
            if (!Number.isNaN(batteryVal)) {
              this.setCapabilityValue('measure_battery', batteryVal).catch((err) => this.error(err));
            }
          }

          // Update battery_charging_state (values: "charging", "discharging", "idle")
          if (data.Charging !== undefined) {
            let chargingState = 'idle';
            if (data.Charging === 'ON') {
              chargingState = 'charging';
            } else if (data.Activity === 'MOWING' || data.Activity === 'GOING_HOME') {
              chargingState = 'discharging';
            }
            this.setCapabilityValue('battery_charging_state', chargingState).catch((err) => this.error(err));
          }

          // Determine if safety stop is active (State = STOPPED and Activity = NONE)
          const currentStateText = data.State !== undefined ? data.State : this.getCapabilityValue('mower_state_text');
          const currentActivity = data.Activity !== undefined ? data.Activity : this.getCapabilityValue('mower_activity');
          const safetyStop = currentStateText === 'STOPPED' && currentActivity === 'NONE';

          // Update alarm_safety (boolean)
          this.setCapabilityValue('alarm_safety', safetyStop).catch((err) => this.error(err));

          const hasError = isRealError(data.LastError);

          // Mapped from Activity: State IN_OPERATION also covers charging in the dock.
          // A pending mow shows as paused, not docked, so the user can still pick docked in
          // the picker to cancel it. Unknown activities also show as paused.
          const mowPending = data.MowPending === true;
          let mowerState = 'paused';
          if (safetyStop || hasError || ERROR_STATES.includes(currentStateText)) {
            mowerState = 'error';
          } else if (currentActivity === 'MOWING' || currentActivity === 'GOING_OUT') {
            mowerState = 'mowing';
          } else if (mowPending) {
            mowerState = 'paused';
          } else if (currentActivity === 'CHARGING' || currentActivity === 'PARKED' || currentActivity === 'GOING_HOME') {
            mowerState = 'docked';
          }
          this.setCapabilityValue('mower_state', mowerState).catch((err) => this.error(err));

          const previousState = this._lastMowerState;
          this._lastMowerState = mowerState;
          if (previousState && mowerState !== previousState) {
            this.driver.homey.flow.getDeviceTriggerCard('mower_state_changed')
              .trigger(this, {}, { state: mowerState })
              .catch((err) => this.error('mower_state_changed trigger error:', err));
          }

          // Update alarm_stuck (boolean)
          this.setCapabilityValue('alarm_stuck', hasError).catch((err) => this.error(err));

          // Update mower_activity (custom text capability)
          if (data.Activity !== undefined) {
            // Homey itself fires mower_activity_changed: never trigger() it.
            this.setCapabilityValue('mower_activity', data.Activity).catch((err) => this.error(err));
          }

          // Update mower_state_text (custom text capability)
          if (data.State !== undefined) {
            this.setCapabilityValue('mower_state_text', data.State).catch((err) => this.error(err));
          }

          // No next start (null, or 1970 from bridges before v1.6.0) clears the value. A start
          // that has just passed keeps the old value until the mower refreshes it.
          if (data.NextStartSchedule !== undefined) {
            try {
              const rawDate = data.NextStartSchedule === null ? null : new Date(data.NextStartSchedule);
              const hasNextStart = rawDate !== null && !Number.isNaN(rawDate.getTime())
                && rawDate.getTime() >= NO_VALUE_BEFORE_MS;
              if (!hasNextStart) {
                this.setCapabilityValue('next_start_schedule', null).catch((err) => this.error(err));
              } else if (rawDate.getTime() > Date.now() - 60000) {
                const formatted = await this.formatLocalTime(rawDate);
                this.setCapabilityValue('next_start_schedule', formatted).catch((err) => this.error(err));
              }
            } catch (err) {
              this.error('Failed to parse NextStartSchedule:', err);
            }
          }

          // A forced mow that waits for the charge to finish. Absent before bridge v1.6.0.
          if (data.MowPending !== undefined) {
            let startsAt = data.MowStartsAt ? new Date(data.MowStartsAt) : null;
            if (startsAt !== null && Number.isNaN(startsAt.getTime())) startsAt = null;

            let pendingText = null;
            if (mowPending) {
              // Not every mower reports a charging estimate, so MowStartsAt can be null.
              pendingText = startsAt
                ? await this.formatLocalTime(startsAt)
                : this.homey.__('device.mowPendingCharging');
            }
            this.setCapabilityValue('mower_mow_pending', pendingText).catch((err) => this.error(err));

            const wasPending = this._mowPending;
            this._mowPending = mowPending;
            if (mowPending && !wasPending) {
              this.triggerMowDeferred(data, pendingText, startsAt)
                .catch((err) => this.error('mow_deferred trigger error:', err));
            }
          }

          // Only sent while charging. Without it: clear the value, but leave it alone on a
          // bridge before v1.6.0 (no MowPending).
          if (data.remainingChargingTime !== undefined) {
            const chargeSecs = Number(data.remainingChargingTime);
            if (!Number.isNaN(chargeSecs)) {
              this.setCapabilityValue('mower_remaining_charge_time', Math.round(chargeSecs / 60)).catch((err) => this.error(err));
            }
          } else if (data.MowPending !== undefined) {
            this.setCapabilityValue('mower_remaining_charge_time', null).catch((err) => this.error(err));
          }

          // Update mower_remaining_time (minutes, 0 when not mowing)
          if (data.RemainingMowTime !== undefined) {
            const remainingSecs = Number(data.RemainingMowTime);
            if (!Number.isNaN(remainingSecs)) {
              const remainingMins = Math.round(remainingSecs / 60);
              this.setCapabilityValue('mower_remaining_time', remainingMins).catch((err) => this.error(err));
            }
          }

          // Update mower_collisions (integer number)
          if (data.numberOfCollisions !== undefined) {
            const collisions = Number(data.numberOfCollisions);
            if (!Number.isNaN(collisions)) {
              const plausible = isPlausibleCounter(collisions, this.lastCollisions, MAX_STEP_COLLISIONS);
              if (this.acceptCounter('numberOfCollisions', collisions, plausible, MAX_STEP_COLLISIONS, retained)) {
                // A confirmed jump happened while offline, so it is no collision right now.
                if (plausible && this.lastCollisions !== undefined && collisions > this.lastCollisions) {
                  this.log(`Collision count increased from ${this.lastCollisions} to ${collisions}. Triggering collision alarm.`);
                  this.triggerCollisionAlarm();
                }
                this.lastCollisions = collisions;
                this.setCapabilityValue('mower_collisions', collisions).catch((err) => this.error(err));
              } else {
                this.error(`Rejected suspicious collisions jump: ${this.lastCollisions} -> ${collisions}`);
              }
            }
          }

          // Update mower_running_time (hours, float rounded to 1 decimal place)
          if (data.totalRunningTime !== undefined) {
            const runningSeconds = Number(data.totalRunningTime);
            if (!Number.isNaN(runningSeconds)) {
              const plausible = isPlausibleCounter(
                runningSeconds, this.lastRunningTimeSeconds, MAX_STEP_RUNNING_SECONDS, RUNNING_ROUNDING_SECONDS,
              );
              if (this.acceptCounter('totalRunningTime', runningSeconds, plausible, MAX_STEP_RUNNING_SECONDS, retained)) {
                const runningHrs = Math.round((runningSeconds / 3600) * 10) / 10;
                this.setCapabilityValue('mower_running_time', runningHrs).catch((err) => this.error(err));
                this.lastRunningTimeSeconds = runningSeconds;
              } else {
                this.error(`Rejected suspicious totalRunningTime jump: ${this.lastRunningTimeSeconds} -> ${runningSeconds}`);
              }
            }
          }

          // Update mower_cutting_time (hours, float rounded to 1 decimal place)
          if (data.totalCuttingTime !== undefined) {
            const cuttingSeconds = Number(data.totalCuttingTime);
            if (!Number.isNaN(cuttingSeconds)) {
              const cuttingHrs = Math.round((cuttingSeconds / 3600) * 10) / 10;
              this.setCapabilityValue('mower_cutting_time', cuttingHrs).catch((err) => this.error(err));
            }
          }

          // Update mower_error (custom text capability)
          if (data.LastError !== undefined) {
            this.setCapabilityValue('mower_error', data.LastError).catch((err) => this.error(err));

            const previousError = this._lastError;
            this._lastError = data.LastError;
            if (isRealError(data.LastError) && data.LastError !== previousError) {
              this.driver.homey.flow.getDeviceTriggerCard('mower_error_occurred')
                .trigger(this, { error: data.LastError }, {})
                .catch((err) => this.error('mower_error_occurred trigger error:', err));
            }
          }

          // Update mower_charging_cycles (integer number)
          if (data.numberOfChargingCycles !== undefined) {
            const cycles = Number(data.numberOfChargingCycles);
            if (!Number.isNaN(cycles)) {
              const plausible = isPlausibleCounter(cycles, this.lastChargingCycles, MAX_STEP_CYCLES);
              if (this.acceptCounter('numberOfChargingCycles', cycles, plausible, MAX_STEP_CYCLES, retained)) {
                this.setCapabilityValue('mower_charging_cycles', cycles).catch((err) => this.error(err));
                this.lastChargingCycles = cycles;
              } else {
                this.error(`Rejected suspicious numberOfChargingCycles jump: ${this.lastChargingCycles} -> ${cycles}`);
              }
            }
          }

          // Update measure_signal_strength (dBm RSSI number)
          if (data.RSSI !== undefined) {
            const rssi = Number(data.RSSI);
            if (!Number.isNaN(rssi)) {
              this.setCapabilityValue('measure_signal_strength', rssi).catch((err) => this.error(err));
            }
          }

          // Update new custom/standard sensors
          if (data.collision !== undefined) {
            this.collisionSensor = !!data.collision;
            if (this.collisionSensor || !this.collisionTimer) {
              this.setCapabilityValue('alarm_collision', this.collisionSensor).catch((err) => this.error(err));
            }
          }
          if (data.lift !== undefined) {
            this.setCapabilityValue('alarm_lift', !!data.lift).catch((err) => this.error(err));
          }
          if (data.upsideDown !== undefined) {
            this.setCapabilityValue('alarm_upside_down', !!data.upsideDown).catch((err) => this.error(err));
          }
          if (data.mowerTemperature !== undefined) {
            this.setCapabilityValue('measure_temperature', Number(data.mowerTemperature)).catch((err) => this.error(err));
          }
          if (data.batteryTemperature !== undefined) {
            this.setCapabilityValue('measure_temperature.battery', Number(data.batteryTemperature)).catch((err) => this.error(err));
          }
          if (data.batteryVoltage !== undefined) {
            this.setCapabilityValue('measure_voltage', Number(data.batteryVoltage)).catch((err) => this.error(err));
          }
          if (data.batteryCurrent !== undefined) {
            this.setCapabilityValue('measure_current', Number(data.batteryCurrent) / 1000).catch((err) => this.error(err));
          }
          if (data.loopSignalStrength !== undefined) {
            this.setCapabilityValue('measure_signal_strength.loop', Number(data.loopSignalStrength)).catch((err) => this.error(err));
          }
          if (data.spotCuttingState !== undefined) {
            const isSpotCutting = Number(data.spotCuttingState) > 0;
            this.setCapabilityValue('mower_spot_cut', isSpotCutting).catch((err) => this.error(err));
          }
          if (data.pitch !== undefined) {
            this.setCapabilityValue('mower_pitch', Number(data.pitch) / 10).catch((err) => this.error(err));
          }
          if (data.roll !== undefined) {
            this.setCapabilityValue('mower_roll', Number(data.roll) / 10).catch((err) => this.error(err));
          }

          // Update toggles (eco mode, garage, radar, frost sensor, sensor control)
          if (data.ecoMode !== undefined) {
            this.setCapabilityValue('mower_eco_mode', data.ecoMode === 'ON').catch((err) => this.error(err));
          }
          if (data.garageEnabled !== undefined) {
            this.setCapabilityValue('mower_garage_enabled', data.garageEnabled === 'ON').catch((err) => this.error(err));
          }
          if (data.radarEnabled !== undefined) {
            this.setCapabilityValue('mower_radar_enabled', data.radarEnabled === 'ON').catch((err) => this.error(err));
          }
          if (data.frostSensorEnabled !== undefined && this.hasCapability('mower_frost_protection')) {
            this.setCapabilityValue('mower_frost_protection', data.frostSensorEnabled === 'ON').catch((err) => this.error(err));
          }
          if (data.sensorControlEnabled !== undefined) {
            this.setCapabilityValue('mower_sensor_control', data.sensorControlEnabled === 'ON').catch((err) => this.error(err));
          }

          // Update device info settings if not already set or if changed
          if (data.Manufacturer && this.settings.manufacturer !== String(data.Manufacturer)) {
            this.setSetting('manufacturer', String(data.Manufacturer));
          }
          if (data.Model && this.settings.model !== String(data.Model)) {
            this.setSetting('model', String(data.Model));
          }
          if (data.SerialNumber && this.settings.serialNumber !== String(data.SerialNumber)) {
            this.setSetting('serialNumber', String(data.SerialNumber));
          }
          // A status fetched before a schedule write must not undo it: wait until the write is
          // confirmed, or SCHEDULE_WRITE_GRACE_MS has passed (changed in the official app).
          if (Array.isArray(data.ScheduleTasks)) {
            const pending = this._pendingScheduleWrite;
            const incomingKey = normalizeTasks(data.ScheduleTasks);
            const isPendingConfirmed = pending && incomingKey === pending.key;
            const isPendingExpired = pending && (Date.now() - pending.since) > SCHEDULE_WRITE_GRACE_MS;

            if (!pending || isPendingConfirmed || isPendingExpired) {
              if (pending) this._pendingScheduleWrite = null;
              this.saveSettings(scheduleTasksToWeekFields(data.ScheduleTasks))
                .catch((err) => this.error('Failed to sync schedule settings from device:', err));
            }
          }
          if (data.SoftwarePlatform && this.settings.software_platform !== String(data.SoftwarePlatform)) {
            this.setSetting('software_platform', String(data.SoftwarePlatform));
          }
          if (data.SoftwareVersion && this.settings.software_version !== String(data.SoftwareVersion)) {
            this.setSetting('software_version', String(data.SoftwareVersion));
          }
          if (data.SoftwareBundle && this.settings.software_bundle !== String(data.SoftwareBundle)) {
            this.setSetting('software_bundle', String(data.SoftwareBundle));
          }
          if (data.HardwareRevision !== undefined && this.settings.hardware_revision !== String(data.HardwareRevision)) {
            this.setSetting('hardware_revision', String(data.HardwareRevision));
          }
          if (data.ProductionTime && this.settings.production_time !== String(data.ProductionTime)) {
            this.setSetting('production_time', String(data.ProductionTime));
          }

          // Update drive_past_wire setting
          if (data.drivePastWire !== undefined && this.settings.drive_past_wire !== Number(data.drivePastWire)) {
            const val = Number(data.drivePastWire);
            if (!Number.isNaN(val)) {
              this.setSetting('drive_past_wire', val);
            }
          }

          // Update reversing_distance setting
          if (data.reversingDistance !== undefined && this.settings.reversing_distance !== Number(data.reversingDistance)) {
            const val = Number(data.reversingDistance);
            if (!Number.isNaN(val)) {
              this.setSetting('reversing_distance', val);
            }
          }

        } catch (err) {
          this.error('Failed to parse or map incoming MQTT status message:', err);
        }
      };

      const subscribeTopics = async (client) => {
        this.startSilenceTimer();
        try {
          // Bridge first: a new version resets seenStatusFields, which the status then fills.
          const bridgeTopic = `${this.settings.topic}/bridge`;
          this.log(`Subscribing to ${bridgeTopic}`);
          await client.subscribeAsync(bridgeTopic);

          this.log(`Subscribing to ${this.statusTopic}`);
          await client.subscribeAsync(this.statusTopic);

          const availabilityTopic = `${this.settings.topic}/availability`;
          this.log(`Subscribing to ${availabilityTopic}`);
          await client.subscribeAsync(availabilityTopic);

          const mowerTopic = `${this.settings.topic}/mower`;
          this.log(`Subscribing to ${mowerTopic}`);
          await client.subscribeAsync(mowerTopic);

          this.log('MQTT subscriptions successful');
        } catch (error) {
          this.error('Subscription failed:', error);
        }
      };

      this.log('Connecting to MQTT broker:', this.settings.host);
      const client = await this.driver.connectMQTT(this.settings);
      if (this.isObsolete(run)) {
        await client.endAsync();
        throw new Error('Connection replaced by a newer one');
      }
      this.client = client;

      client
        .on('error', (error) => {
          this.error('MQTT Client Error:', error);
          this.updateAvailability();
          // mqtt.js reconnects by itself after socket errors. Only rebuild an ended client.
          if (this.client === client && client.disconnected) {
            this.restartDevice().catch((err) => this.error(err));
          }
        })
        .on('offline', () => {
          this.log('MQTT broker went offline');
          this.updateAvailability();
        })
        .on('reconnect', () => this.log('MQTT client attempting reconnect'))
        .on('close', () => {
          this.log('MQTT client connection closed');
          this.updateAvailability();
        })
        .on('connect', () => {
          this.log('MQTT connection established / restored');
          this.updateAvailability();
          subscribeTopics(client).catch((err) => this.error('Error subscribing to topics:', err));
        })
        .on('message', handleMessage);

      if (client.connected) {
        await subscribeTopics(client);
      }
    } catch (error) {
      this.error('MQTT connection setup failed:', error);
      throw error;
    }
  }

  /**
   * Register listeners for capabilities
   */
  registerListeners() {
    // onInit() runs again on every restart, on the same device instance.
    if (this.listenersRegistered) return;
    this.listenersRegistered = true;
    this.log('Registering capability listeners');

    this.registerCapabilityListener('mower_state', async (value) => {
      this.log('mower_state set to:', value);
      if (value === 'mowing') {
        // A second MOW does nothing while a mow waits for the charge to finish.
        if (this._mowPending === true) {
          throw new Error(this.homey.__('device.mowAlreadyPending'));
        }
        await this.sendCommand('MOW');
      } else if (value === 'docked') {
        await this.sendCommand('PARK');
      } else if (value === 'paused') {
        await this.sendCommand('PAUSE');
      } else {
        throw new Error(this.homey.__('errors.stateNotSelectable'));
      }
    });

    this.registerCapabilityListener('mower_eco_mode', async (value) => {
      this.assertFieldSupported('ecoMode');
      this.log('mower_eco_mode set to:', value);
      const payload = value ? 'ON' : 'OFF';
      await this.sendCommand(`ECO_MODE ${payload}`);
    });

    this.registerCapabilityListener('mower_garage_enabled', async (value) => {
      this.assertFieldSupported('garageEnabled');
      this.log('mower_garage_enabled set to:', value);
      const payload = value ? 'ON' : 'OFF';
      await this.sendCommand(`GARAGE_ENABLED ${payload}`);
    });

    this.registerCapabilityListener('mower_radar_enabled', async (value) => {
      this.assertFieldSupported('radarEnabled');
      this.log('mower_radar_enabled set to:', value);
      const payload = value ? 'ON' : 'OFF';
      await this.sendCommand(`RADAR_ENABLED ${payload}`);
    });

    this.registerCapabilityListener('mower_sensor_control', async (value) => {
      this.assertFieldSupported('sensorControlEnabled');
      this.log('mower_sensor_control set to:', value);
      const payload = value ? 'ON' : 'OFF';
      await this.sendCommand(`SENSOR_CONTROL ${payload}`);
    });

    this.registerCapabilityListener('mower_spot_cut', async (value) => {
      this.assertFieldSupported('spotCuttingState');
      this.log('mower_spot_cut set to:', value);
      if (value) {
        await this.sendCommand('SPOT_CUT');
      } else {
        await this.sendCommand('STOP_SPOT_CUT');
      }
    });
  }

  /**
   * Publishes command to the MQTT command topic
   */
  async sendCommand(command) {
    if (!this.client || !this.client.connected) {
      throw new Error(this.homey.__('errors.brokerNotConnected'));
    }
    // Commands are not retained: an offline bridge never gets them.
    if (this.bridgeOnline === false || this.bridgeSilent) throw new Error(this.homey.__('device.bridgeOffline'));

    this.log(`Sending command: ${command} to ${this.commandTopic}`);
    await this.client.publishAsync(this.commandTopic, command);
  }

  /**
   * Sets the duration (minutes) of a manual mow.
   */
  async setMowDuration(minutes) {
    this.assertFieldSupported('customMowDuration');
    await this.sendCommand(`MOW_DURATION ${minutes * 60}`);
    this.setSetting('mow_duration', minutes);
  }

  /**
   * Registered apart from registerListeners(): mower_frost_protection is removed from
   * mowers without a frost sensor, and can come back while the device runs.
   */
  registerFrostListener() {
    if (this.frostListenerRegistered || !this.hasCapability('mower_frost_protection')) return;
    this.frostListenerRegistered = true;
    this.registerCapabilityListener('mower_frost_protection', async (value) => {
      this.assertFieldSupported('frostSensorEnabled');
      this.log('mower_frost_protection set to:', value);
      const payload = value ? 'ON' : 'OFF';
      await this.sendCommand(`FROST_SENSOR ${payload}`);
    });
  }

  /**
   * Capabilities this device should have, in order: the driver's list minus the ones
   * this mower has been found not to support (see updateFrostSupport()).
   */
  getCorrectCapabilities() {
    const unsupported = this.getStoreValue('unsupportedCapabilities') || [];
    return this.driver.deviceCapabilities.filter((cap) => !unsupported.includes(cap));
  }

  /**
   * Migrates capabilities, enforcing getCorrectCapabilities() and its exact order.
   * Leaves the device unavailable when it changed anything; the next availability
   * update from MQTT clears that.
   */
  async migrate() {
    // Also runs while the device is live (see updateFrostSupport()), so it can overlap
    // with the one in onInit().
    if (this.migrating) return;
    this.migrating = true;
    try {
      await DeviceMigrator.migrateCapabilities(this, this.getCorrectCapabilities());
    } catch (error) {
      this.error('Capability migration failed:', error);
    } finally {
      this.migrating = false;
    }
  }

  /**
   * Keeps the collision alarm on for a while after the collision counter went up.
   */
  triggerCollisionAlarm() {
    this.setCapabilityValue('alarm_collision', true).catch((err) => this.error(err));
    this.homey.clearTimeout(this.collisionTimer);
    this.collisionTimer = this.homey.setTimeout(() => {
      this.collisionTimer = null;
      this.setCapabilityValue('alarm_collision', !!this.collisionSensor).catch((err) => this.error(err));
    }, COLLISION_ALARM_MS);
  }

  /**
   * Evaluates and updates device availability in Homey based on the MQTT bridge & mower states.
   */
  updateAvailability() {
    if (this.stopped) return;
    if (!this.client || !this.client.connected) {
      this.setUnavailable(this.homey.__('device.connectionError')).catch((err) => this.error(err));
      this.setCapabilityValue('alarm_connectivity', true).catch((err) => this.error(err));
      return;
    }

    if (this.bridgeSilent) {
      this.setUnavailable(this.homey.__('device.bridgeOffline')).catch((err) => this.error(err));
      this.setCapabilityValue('alarm_connectivity', true).catch((err) => this.error(err));
      return;
    }

    if (this.bridgeOnline === undefined || this.mowerOnline === undefined) {
      // Don't flash unavailable immediately at startup while waiting for retained topics
      return;
    }

    if (this.bridgeOnline === false) {
      this.setUnavailable(this.homey.__('device.bridgeOffline')).catch((err) => this.error(err));
      this.setCapabilityValue('alarm_connectivity', true).catch((err) => this.error(err));
      return;
    }

    if (this.mowerOnline === false) {
      this.setUnavailable(this.homey.__('device.mowerOffline')).catch((err) => this.error(err));
      this.setCapabilityValue('alarm_connectivity', true).catch((err) => this.error(err));
      return;
    }

    // Both online and client is connected
    this.setAvailable().catch((err) => this.error(err));
    this.setCapabilityValue('alarm_connectivity', false).catch((err) => this.error(err));
  }

  /**
   * Saves the settings that differ from the current ones. Restores the local copy when the
   * save fails, so the next status tries again.
   */
  async saveSettings(settings) {
    const changed = {};
    const previous = {};
    Object.keys(settings).forEach((key) => {
      if (this.settings[key] === settings[key]) return;
      changed[key] = settings[key];
      previous[key] = this.settings[key];
    });
    if (!Object.keys(changed).length) return;

    this.log('Updating settings:', changed);
    Object.assign(this.settings, changed);
    try {
      await this.setSettings(changed);
    } catch (err) {
      Object.keys(changed).forEach((key) => {
        if (this.settings[key] === changed[key]) this.settings[key] = previous[key];
      });
      throw err;
    }
  }

  setSetting(key, value) {
    this.saveSettings({ [key]: value })
      .catch((err) => this.error(`Failed to update setting ${key}:`, err));
  }

  async setSensorControlSensitivity(sensitivity) {
    this.assertFieldSupported('sensorControlSensitivity');
    await this.sendCommand(`SENSOR_CONTROL_SENSITIVITY ${sensitivity}`);
  }

  async setDrivePastWire(distance) {
    this.assertFieldSupported('drivePastWire');
    await this.sendCommand(`DRIVE_PAST_WIRE ${distance}`);
    this.setSetting('drive_past_wire', distance);
  }

  /**
   * Sends a full weekly schedule: an array of { days, start, duration_minutes }.
   */
  async sendWeekSchedule(tasks) {
    const previous = this._pendingScheduleWrite;
    this._pendingScheduleWrite = { key: normalizeTasks(tasks), since: Date.now() };
    try {
      await this.sendCommand(tasks.length ? `SET_SCHEDULE ${JSON.stringify(tasks)}` : 'CLEAR_SCHEDULE');
    } catch (err) {
      this._pendingScheduleWrite = previous;
      throw err;
    }
  }

  /**
   * Flow action: one time range on the selected days, replacing the whole weekly schedule.
   */
  async setWeekScheduleFromFlow(days, fromRaw, toRaw) {
    this.assertFieldSupported('ScheduleTasks');
    if (!Array.isArray(days) || !days.length) {
      throw new Error(this.homey.__('errors.noDaySelected'));
    }
    const start = parseTimeToMinutes(fromRaw);
    const end = parseTimeToMinutes(toRaw, true);
    if (start === null || end === null || end <= start) {
      throw new Error(this.homey.__('errors.invalidTimeRange', { range: `${fromRaw}-${toRaw}` }));
    }

    const tasks = [{
      days: [...days],
      start: minutesToHHMM(start),
      duration_minutes: end - start,
    }];
    await this.sendWeekSchedule(tasks);
    await this.saveSettings(scheduleTasksToWeekFields(tasks))
      .catch((err) => this.error('Failed to update schedule settings:', err));
  }

  /**
   * Formats a Date as "Mon DD HH:MM" in Homey's timezone, rounded to the nearest minute.
   */
  async formatLocalTime(date) {
    const rounded = new Date(Math.round(date.getTime() / 60000) * 60000);
    const timeZone = await this.homey.clock.getTimezone();

    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(rounded);

    const partMap = {};
    for (const p of parts) {
      partMap[p.type] = p.value;
    }

    return `${partMap.month} ${partMap.day} ${partMap.hour}:${partMap.minute}`;
  }

  /**
   * Fires mow_deferred for a forced mow that waits for the charge to finish. The override
   * window starts at the command, so the wait is taken off the requested mowing time.
   */
  async triggerMowDeferred(data, pendingText, startsAt) {
    const tokens = {
      starts_at: pendingText,
      override_ends_at: '',
      delay_minutes: 0,
      mow_minutes_left: 0,
    };

    const overrideStart = data.OverrideStartSchedule ? new Date(data.OverrideStartSchedule) : null;
    const overrideDuration = Number(data.OverrideDuration);
    const hasOverride = overrideStart !== null && !Number.isNaN(overrideStart.getTime())
      && !Number.isNaN(overrideDuration) && overrideDuration > 0;
    const overrideEnd = hasOverride ? new Date(overrideStart.getTime() + (overrideDuration * 1000)) : null;

    if (overrideEnd) tokens.override_ends_at = await this.formatLocalTime(overrideEnd);

    // Without a charging estimate, report the whole remaining override window.
    const mowingFrom = startsAt ? startsAt.getTime() : Date.now();
    if (startsAt) tokens.delay_minutes = Math.max(0, Math.round((startsAt.getTime() - Date.now()) / 60000));
    if (overrideEnd) tokens.mow_minutes_left = Math.max(0, Math.round((overrideEnd.getTime() - mowingFrom) / 60000));

    this.log(`Mow deferred: starts at ${tokens.starts_at}, override ends ${tokens.override_ends_at || 'unknown'}, `
      + `${tokens.delay_minutes} min charging first, ${tokens.mow_minutes_left} min mowing left`);

    await this.driver.homey.flow.getDeviceTriggerCard('mow_deferred').trigger(this, tokens, {});
  }

};
