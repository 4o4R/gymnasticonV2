/**
 * Generic Cadence Sensor Client
 *
 * Connects to any Bluetooth LE device advertising the standard
 * Cycling Speed and Cadence service (UUID 0x1816) and emits cadence data.
 *
 * Works with: devices exposing the standard CSC profile (0x1816/0x2a5b)
 *
 * Data flow:
 * Device broadcasts CSC service (0x1816)
 *   → CSC Measurement characteristic (0x2a5b)
 *   → Flags + optional wheel revolution data + crank revolution data
 *   → App calculates cadence from: crankRevolutions / timeInterval
 */

import {EventEmitter} from 'events';
import {ScanCoordinator, createScanTag, waitForPeripheral} from '../util/scan-coordinator.js';
import {disconnectPeripheral} from '../util/noble-wrapper.js';

const EVENT_TIME_MAX = 0x10000;
const CRANK_REV_MAX = 0x10000;
const EVENT_TIME_UNIT_SECONDS = 1 / 1024;
const DEFAULT_SERVICE_UUID = '1816';  // Standard Cycling Speed and Cadence service
const DEFAULT_CHARACTERISTIC_UUID = '2a5b';  // CSC Measurement
const WHEEL_DATA_BYTES = 6;  // uint32 revolutions + uint16 event time
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 8;
const DEFAULT_RETRY_DELAY_MS = 60000;
const DEFAULT_MAX_RETRY_DELAY_MS = 300000;

function counterDelta(current, previous, maxValue) {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) {
    return 0;
  }
  if (current >= previous) {
    return current - previous;
  }
  return (maxValue - previous) + current;
}

export class CadenceSensorClient extends EventEmitter {
  constructor(noble, options = {}) {
    super();
    this.noble = noble;
    this.logger = options.logger || console;
    this.connectionManager = options.connectionManager;

    // Teaching note: discovery goes through the shared scan owner so this
    // client's timeout cannot stop the radio for the heart-rate/speed clients.
    this.scanCoordinator = options.scanCoordinator || new ScanCoordinator(noble, {logger: this.logger});
    this.scanTag = options.scanTag || createScanTag('cadence-sensor');

    // Search parameters
    this.deviceName = options.deviceName;  // Optional: filter by name (e.g., "Wahoo Cadence")
    this.serviceUuid = String(options.serviceUuid || DEFAULT_SERVICE_UUID).toLowerCase();
    this.characteristicUuid = String(options.characteristicUuid || DEFAULT_CHARACTERISTIC_UUID).toLowerCase();

    // Connection parameters
    this.connectTimeout = Number.isFinite(options.connectTimeout)
      ? options.connectTimeout
      : DEFAULT_CONNECT_TIMEOUT_SECONDS;  // seconds
    this.statTimeout = Number.isFinite(options.statTimeout) ? options.statTimeout : 5000;  // milliseconds between expected updates
    this.maxConnectRetries = Number.isFinite(options.maxConnectRetries) ? options.maxConnectRetries : Infinity;
    this.retryDelay = Number.isFinite(options.retryDelay) ? options.retryDelay : DEFAULT_RETRY_DELAY_MS;  // ms before retry
    this.maxRetryDelay = Number.isFinite(options.maxRetryDelay) ? options.maxRetryDelay : DEFAULT_MAX_RETRY_DELAY_MS;

    // State tracking
    this.peripheral = null;
    this.characteristic = null;
    this.lastEventTime = null;
    this.crankRevolutions = 0;
    this.isConnected = false;
    this.connecting = false;
    this.shouldReconnect = true;
    this.connectionGeneration = 0;
    this.discoveryAttempt = null;

    // Timers
    this.connectTimer = null;
    this.statTimer = null;
    this.retryTimer = null;
    this.retryCount = 0;

    this.onCadenceDataBound = (data) => this.onCadenceData(data);
    this.onDisconnectBound = () => this.onDisconnect();
  }

  /**
   * Start discovery and connection process.
   * Emits 'connected' on success, 'connect-failed' on failure.
   */
  async connect() {
    if (this.isConnected || this.connecting) {
      return;
    }
    this.connecting = true;
    this.shouldReconnect = true;
    const generation = ++this.connectionGeneration;
    this.logger.log('[CadenceSensorClient] Starting cadence sensor discovery...');

    try {
      // Phase 1: Scan for cadence sensor
      const timeoutMs = Number.isFinite(this.connectTimeout) && this.connectTimeout > 0
        ? Math.round(this.connectTimeout * 1000)
        : 0;
      const peripheral = await this.scanForPeripheral(timeoutMs);
      if (generation !== this.connectionGeneration) return;
      this.peripheral = peripheral;

      if (!this.shouldReconnect) {
        this.connecting = false;
        this.cleanupConnection();
        return;
      }

      if (!this.peripheral) {
        this.emit('connect-failed', 'Cadence sensor not found');
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }

      if (typeof this.peripheral.connectAsync !== 'function') {
        throw new Error('Cadence sensor discovery returned a non-connectable peripheral');
      }

      const name = this.peripheral?.advertisement?.localName || 'Unknown';
      this.logger.log(`[CadenceSensorClient] Found cadence sensor: ${name}`);

      // Phase 2: Connect to device
      if (this.connectionManager) {
        await this.connectionManager.connect(peripheral, {
          isCancelled: () => !this.shouldReconnect || generation !== this.connectionGeneration,
        });
      } else {
        await peripheral.connectAsync();
      }
      if (generation !== this.connectionGeneration) {
        // A controller can report success after stop released our reference.
        // Release that old link, but leave an explicitly adopted successor alone.
        if (this.peripheral !== peripheral) await disconnectPeripheral(peripheral);
        return;
      }
      this.logger.log('[CadenceSensorClient] Connected to peripheral');

      // Phase 3: Discover services and characteristics
      const {characteristics} = await this.peripheral.discoverServicesAndCharacteristicsAsync();
      if (generation !== this.connectionGeneration) return;

      this.characteristic = characteristics.find(c =>
        c.uuid === this.characteristicUuid.toLowerCase()
      );

      if (!this.characteristic) {
        throw new Error(`Characteristic ${this.characteristicUuid} not found`);
      }

      this.logger.log(`[CadenceSensorClient] Discovered cadence measurement characteristic`);

      // Phase 4: Subscribe to notifications
      this.characteristic.on('data', this.onCadenceDataBound);
      await this.characteristic.subscribeAsync();
      if (generation !== this.connectionGeneration) return;

      this.isConnected = true;
      this.connecting = false;
      this.retryCount = 0;
      this.emit('connected');
      this.logger.log('[CadenceSensorClient] Subscribed to cadence notifications');

      // Handle disconnection
      this.peripheral.once('disconnect', this.onDisconnectBound);

    } catch (error) {
      if (generation !== this.connectionGeneration) return;
      this.logger.error(`[CadenceSensorClient] Connection failed: ${error.message}`);
      this.connecting = false;
      this.cleanupConnection();
      if (!this.shouldReconnect) {
        return;
      }
      this.emit('connect-failed', error.message);
      this.scheduleReconnect();
    }
  }

  /**
   * Discover a cadence sensor while holding the shared scan.
   * Teaching note: the coordinator stops the native scan only when the last
   * holder releases, so this client's own timeout leaves the other optional
   * sensors discovering.
   * @param {number} timeoutMs - discovery window (0 = wait forever).
   * @returns {Promise<object|null>} the matching peripheral, or null.
   */
  async scanForPeripheral(timeoutMs) {
    const attempt = new EventEmitter();
    attempt.scanTag = createScanTag(this.scanTag);
    attempt.cancelled = false;
    this.discoveryAttempt = attempt;
    try {
      const scanning = await this.scanCoordinator.acquire(attempt.scanTag);
      if (!scanning || !this.shouldReconnect || attempt.cancelled) {
        return null;
      }
      return await waitForPeripheral(
        this.noble,
        (peripheral) => this.matchesFilter(peripheral),
        {timeoutMs, cancellation: attempt}
      );
    } finally {
      await this.releaseScan(attempt);
    }
  }

  /**
   * Drop this client's claim on the shared scan.
   * @private
   */
  async releaseScan(attempt = this.discoveryAttempt) {
    if (!attempt) return;
    attempt.cancelled = true;
    attempt.emit('cancel');
    if (this.discoveryAttempt === attempt) this.discoveryAttempt = null;
    try {
      await this.scanCoordinator.release(attempt.scanTag);
    } catch (error) {
      console.warn(`[CadenceSensorClient] Failed to release shared scan: ${error?.message || error}`);
    }
  }

  /**
   * Check if a peripheral matches our search criteria.
   * Matches if: device advertises cadence service AND (no name filter OR name matches).
   * If service UUIDs are absent, an explicit name filter can still match.
   */
  matchesFilter(peripheral) {
    const localName = peripheral?.advertisement?.localName || '';
    const nameMatches = this.deviceName
      ? localName.toLowerCase().includes(this.deviceName.toLowerCase())
      : false;
    const serviceUuids = peripheral?.advertisement?.serviceUuids;
    const hasService = Array.isArray(serviceUuids) && serviceUuids.some(
      uuid => uuid?.toLowerCase() === this.serviceUuid.toLowerCase()
    );

    if (this.deviceName) {
      return Array.isArray(serviceUuids) ? nameMatches && hasService : nameMatches;
    }
    return Boolean(hasService);
  }

  /**
   * Parse CSC Measurement data from characteristic notification.
   * Format (standard Cycling Speed and Cadence 0x2a5b):
   *   Byte 0: Flags
   *     bit 0: wheel revolution data present (6 bytes that must be skipped)
   *     bit 1: crank revolution data present
   *   If wheel flag set:
   *     Bytes 1-4: Cumulative Wheel Revolutions (uint32, LE)
   *     Bytes 5-6: Last Wheel Event Time (uint16, LE, in 1/1024 second units)
   *   If crank flag set (after wheel data, offset 7 or 1):
   *     uint16 LE cumulative crank revolutions + uint16 LE last crank event time
   */
  onCadenceData(data) {
    try {
      if (!data || data.length < 1) {
        this.logger.warn('[CadenceSensorClient] Ignoring empty cadence data');
        return;
      }

      const flags = data[0];
      const hasWheelRevolutions = !!(flags & 0x01);
      const hasCrankRevolutions = !!(flags & 0x02);

      if (!hasCrankRevolutions) {
        this.logger.warn('[CadenceSensorClient] Cadence data has no crank revolution count');
        return;
      }

      const crankOffset = hasWheelRevolutions ? 1 + WHEEL_DATA_BYTES : 1;
      if (data.length < crankOffset + 4) {
        this.logger.warn(`[CadenceSensorClient] Ignoring truncated crank data: ${data.length} bytes`);
        return;
      }

      const newCrankRevolutions = data.readUInt16LE(crankOffset);
      const eventTime = data.readUInt16LE(crankOffset + 2);

      // Calculate time since last event (handle wraparound)
      const hasPrevious = this.lastEventTime !== null;
      const timeDelta = hasPrevious
        ? counterDelta(eventTime, this.lastEventTime, EVENT_TIME_MAX)
        : 0;
      const timeSinceLastEvent = timeDelta * EVENT_TIME_UNIT_SECONDS;

      // Calculate revolutions since last event
      const revolutionsSinceLastEvent = hasPrevious
        ? counterDelta(newCrankRevolutions, this.crankRevolutions, CRANK_REV_MAX)
        : 0;

      this.crankRevolutions = newCrankRevolutions;
      this.lastEventTime = eventTime;

      // Calculate cadence: RPM = (revolutions / time) * 60
      let cadenceRpm = 0;
      if (timeSinceLastEvent > 0) {
        cadenceRpm = (revolutionsSinceLastEvent / timeSinceLastEvent) * 60;
      }

      // Restart watchdog timer (we're getting data)
      this.startStatTimer();

      // Emit stats for app to consume
      this.emit('stats', {
        crankRevolutions: this.crankRevolutions,
        revolutionsSinceLastEvent,
        timeSinceLastEvent,  // seconds
        cadenceRpm: Math.round(cadenceRpm),  // RPM
        timestamp: Date.now(),
      });

    } catch (error) {
      this.logger.error(`[CadenceSensorClient] Error parsing cadence data: ${error.message}`);
    }
  }

  /**
   * Start or restart the watchdog timer.
   * If we don't receive data within statTimeout, assume device disconnected.
   */
  startStatTimer() {
    if (!Number.isFinite(this.statTimeout) || this.statTimeout <= 0) {
      return;
    }
    if (this.statTimer) {
      clearTimeout(this.statTimer);
    }
    this.statTimer = setTimeout(() => {
      this.logger.warn('[CadenceSensorClient] No cadence data received - assuming disconnect');
      this.onDisconnect();
    }, this.statTimeout);
  }

  /**
   * Handle unexpected disconnection.
   * Attempt to reconnect with exponential backoff.
   */
  onDisconnect() {
    if (!this.isConnected && !this.connecting) return;  // Already handled
    if (!this.shouldReconnect) {
      this.cleanupConnection();
      return;
    }

    this.isConnected = false;
    this.connecting = false;
    this.logger.warn('[CadenceSensorClient] Cadence sensor disconnected');
    this.emit('disconnect-detected');

    this.clearStatTimer();
    this.cleanupConnection();

    this.scheduleReconnect();
  }

  /**
   * Schedule reconnection attempt with exponential backoff.
   */
  scheduleReconnect() {
    if (!this.shouldReconnect) return;
    if (Number.isFinite(this.maxConnectRetries) && this.retryCount >= this.maxConnectRetries) {
      this.logger.error(`[CadenceSensorClient] Max reconnection attempts (${this.maxConnectRetries}) reached`);
      this.emit('connection-failed');
      return;
    }

    const delay = Math.min(this.retryDelay * Math.pow(2, this.retryCount), this.maxRetryDelay);
    this.retryCount++;

    const attemptLabel = Number.isFinite(this.maxConnectRetries)
      ? `${this.retryCount}/${this.maxConnectRetries}`
      : `${this.retryCount}`;
    this.logger.log(`[CadenceSensorClient] Scheduling reconnect in ${delay}ms (attempt ${attemptLabel})`);

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    this.retryTimer = setTimeout(() => this.reconnect(), Math.round(delay));
  }

  /**
   * Attempt to reconnect after disconnect.
   */
  async reconnect() {
    if (!this.shouldReconnect) return;
    const generation = this.connectionGeneration;
    try {
      await this.disconnect({reconnect: true});  // Clean up old connection
      if (!this.shouldReconnect || generation !== this.connectionGeneration) return;
      await this.connect();
    } catch (error) {
      if (!this.shouldReconnect || generation !== this.connectionGeneration) return;
      this.logger.error(`[CadenceSensorClient] Reconnection failed: ${error.message}`);
      this.scheduleReconnect();
    }
  }

  /**
   * Disconnect and clean up.
   */
  async disconnect({reconnect = false} = {}) {
    if (!reconnect) {
      this.shouldReconnect = false;
      this.connectionGeneration += 1;
    }
    const generation = this.connectionGeneration;
    this.clearStatTimer();
    this.clearRetryTimer();
    // Give the radio back immediately; a pending discovery then settles and is
    // discarded by the shouldReconnect guard in connect().
    await this.releaseScan();
    if (generation !== this.connectionGeneration) return;

    if (this.characteristic) {
      try {
        await this.characteristic.unsubscribeAsync();
      } catch (e) {
        this.logger.warn(`[CadenceSensorClient] Failed to unsubscribe: ${e.message}`);
      }
    }
    if (generation !== this.connectionGeneration) return;

    if (this.peripheral) {
      try {
        await disconnectPeripheral(this.peripheral);
      } catch (e) {
        this.logger.warn(`[CadenceSensorClient] Failed to disconnect: ${e.message}`);
      }
    }

    if (generation === this.connectionGeneration) this.cleanupConnection();
  }

  /**
   * Get current connection status.
   */
  getStatus() {
    return {
      connected: this.isConnected,
      crankRevolutions: this.crankRevolutions,
      deviceName: this.peripheral?.advertisement?.localName || 'Unknown',
    };
  }

  clearStatTimer() {
    if (this.statTimer) {
      clearTimeout(this.statTimer);
      this.statTimer = null;
    }
  }

  clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  cleanupConnection() {
    this.isConnected = false;
    this.connecting = false;
    this.lastEventTime = null;
    this.crankRevolutions = 0;
    if (this.characteristic) {
      this.characteristic.removeListener('data', this.onCadenceDataBound);
      this.characteristic = null;
    }
    if (this.peripheral) {
      this.peripheral.removeListener('disconnect', this.onDisconnectBound);
      const peripheral = this.peripheral;
      this.peripheral = null;
      // Teaching note: the stats watchdog may fire while the link is still up
      // (the sensor is merely silent). Tear the connection down proactively so
      // the reconnect path doesn't hit "already connected" against the same device.
      if (peripheral.state === 'connected' && typeof peripheral.disconnectAsync === 'function') {
        peripheral.disconnectAsync().catch(() => {});
      }
    }
  }
}
