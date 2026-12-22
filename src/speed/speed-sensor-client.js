/**
 * Generic Speed Sensor Client
 *
 * Connects to any Bluetooth LE device advertising the standard
 * Cycling Speed and Cadence service (UUID 0x1816) and emits speed data.
 *
 * Works with: devices exposing the standard CSC profile (0x1816/0x2a5b)
 *
 * Data flow:
 * Device broadcasts CSC service (0x1816)
 *   → CSC Measurement characteristic (0x2a5b)
 *   → Flags + optional wheel revolution data + optional crank revolution data
 *   → App calculates speed from: wheelRevolutions * wheelCircumference / timeInterval
 */

import {EventEmitter} from 'events';
import {ScanCoordinator, createScanTag, waitForPeripheral} from '../util/scan-coordinator.js';
import {disconnectPeripheral} from '../util/noble-wrapper.js';

const EVENT_TIME_MAX = 0x10000;
const WHEEL_REV_MAX = 0x100000000;
const EVENT_TIME_UNIT_SECONDS = 1 / 1024;
const DEFAULT_WHEEL_CIRCUMFERENCE_M = 2.1;
const DEFAULT_SERVICE_UUID = '1816';  // Standard Cycling Speed and Cadence service
const DEFAULT_CHARACTERISTIC_UUID = '2a5b';  // CSC Measurement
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

export class SpeedSensorClient extends EventEmitter {
  constructor(noble, options = {}) {
    super();
    this.noble = noble;
    this.logger = options.logger || console;
    this.connectionManager = options.connectionManager;

    // Teaching note: discovery goes through the shared scan owner so this
    // client's timeout cannot stop the radio for the heart-rate/cadence clients.
    this.scanCoordinator = options.scanCoordinator || new ScanCoordinator(noble, {logger: this.logger});
    this.scanTag = options.scanTag || createScanTag('speed-sensor');

    // Search parameters
    this.deviceName = options.deviceName;  // Optional: filter by name (e.g., "Wahoo Speed")
    this.serviceUuid = String(options.serviceUuid || DEFAULT_SERVICE_UUID).toLowerCase();
    this.characteristicUuid = String(options.characteristicUuid || DEFAULT_CHARACTERISTIC_UUID).toLowerCase();
    this.wheelCircumferenceM = Number.isFinite(options.wheelCircumferenceM) && options.wheelCircumferenceM > 0
      ? options.wheelCircumferenceM
      : DEFAULT_WHEEL_CIRCUMFERENCE_M;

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
    this.wheelRevolutions = 0;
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

    this.onSpeedDataBound = (data) => this.onSpeedData(data);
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
    this.logger.log('[SpeedSensorClient] Starting speed sensor discovery...');

    try {
      // Phase 1: Scan for speed sensor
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
        this.emit('connect-failed', 'Speed sensor not found');
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }

      if (typeof this.peripheral.connectAsync !== 'function') {
        throw new Error('Speed sensor discovery returned a non-connectable peripheral');
      }

      const name = this.peripheral?.advertisement?.localName || 'Unknown';
      this.logger.log(`[SpeedSensorClient] Found speed sensor: ${name}`);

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
      this.logger.log('[SpeedSensorClient] Connected to peripheral');

      // Phase 3: Discover services and characteristics
      const {characteristics} = await this.peripheral.discoverServicesAndCharacteristicsAsync();
      if (generation !== this.connectionGeneration) return;

      this.characteristic = characteristics.find(c =>
        c.uuid === this.characteristicUuid.toLowerCase()
      );

      if (!this.characteristic) {
        throw new Error(`Characteristic ${this.characteristicUuid} not found`);
      }

      this.logger.log(`[SpeedSensorClient] Discovered speed measurement characteristic`);

      // Phase 4: Subscribe to notifications
      this.characteristic.on('data', this.onSpeedDataBound);
      await this.characteristic.subscribeAsync();
      if (generation !== this.connectionGeneration) return;

      this.isConnected = true;
      this.connecting = false;
      this.retryCount = 0;
      this.emit('connected');
      this.logger.log('[SpeedSensorClient] Subscribed to speed notifications');

      // Handle disconnection
      this.peripheral.once('disconnect', this.onDisconnectBound);

    } catch (error) {
      if (generation !== this.connectionGeneration) return;
      this.logger.error(`[SpeedSensorClient] Connection failed: ${error.message}`);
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
   * Discover a speed sensor while holding the shared scan.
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
      console.warn(`[SpeedSensorClient] Failed to release shared scan: ${error?.message || error}`);
    }
  }

  /**
   * Check if a peripheral matches our search criteria.
   * Matches if: device advertises speed service AND (no name filter OR name matches).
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
   *     bit 0: wheel revolution data present
   *     bit 1: crank revolution data present
   *   If wheel flag set:
   *     Bytes 1-4: Cumulative Wheel Revolutions (uint32, LE)
   *     Bytes 5-6: Last Wheel Event Time (uint16, LE, in 1/1024 second units)
   *   If crank flag set (after wheel data, offset 7 or 1):
   *     uint16 LE cumulative crank revolutions + uint16 LE last crank event time
   */
  onSpeedData(data) {
    try {
      if (!data || data.length < 1) {
        this.logger.warn('[SpeedSensorClient] Ignoring empty speed data');
        return;
      }

      const flags = data[0];
      const hasWheelRevolutions = !!(flags & 0x01);

      if (!hasWheelRevolutions) {
        this.logger.warn('[SpeedSensorClient] Speed data has no wheel revolution count');
        return;
      }

      // Wheel data needs flags (1) + revolutions (4) + event time (2) = 7 bytes.
      if (data.length < 7) {
        this.logger.warn(`[SpeedSensorClient] Ignoring truncated wheel data: ${data.length} bytes`);
        return;
      }

      const newWheelRevolutions = data.readUInt32LE(1);
      const eventTime = data.readUInt16LE(5);

      // Calculate time since last event (handle wraparound)
      const hasPrevious = this.lastEventTime !== null;
      const timeDelta = hasPrevious
        ? counterDelta(eventTime, this.lastEventTime, EVENT_TIME_MAX)
        : 0;
      const timeSinceLastEvent = timeDelta * EVENT_TIME_UNIT_SECONDS;

      // Calculate revolutions since last event
      const revolutionsSinceLastEvent = hasPrevious
        ? counterDelta(newWheelRevolutions, this.wheelRevolutions, WHEEL_REV_MAX)
        : 0;

      this.wheelRevolutions = newWheelRevolutions;
      this.lastEventTime = eventTime;

      // Calculate speed: m/s = revolutions * wheel circumference / time
      const speedMps = hasPrevious && timeDelta > 0
        ? (revolutionsSinceLastEvent * this.wheelCircumferenceM) / timeSinceLastEvent
        : 0;

      // Restart watchdog timer (we're getting data)
      this.startStatTimer();

      // Emit stats for app to consume
      this.emit('stats', {
        wheelRevolutions: this.wheelRevolutions,
        revolutionsSinceLastEvent,
        timeSinceLastEvent,  // seconds
        speedMps,
        timestamp: Date.now(),
      });

    } catch (error) {
      this.logger.error(`[SpeedSensorClient] Error parsing speed data: ${error.message}`);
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
      this.logger.warn('[SpeedSensorClient] No speed data received - assuming disconnect');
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
    this.logger.warn('[SpeedSensorClient] Speed sensor disconnected');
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
      this.logger.error(`[SpeedSensorClient] Max reconnection attempts (${this.maxConnectRetries}) reached`);
      this.emit('connection-failed');
      return;
    }

    const delay = Math.min(this.retryDelay * Math.pow(2, this.retryCount), this.maxRetryDelay);
    this.retryCount++;

    const attemptLabel = Number.isFinite(this.maxConnectRetries)
      ? `${this.retryCount}/${this.maxConnectRetries}`
      : `${this.retryCount}`;
    this.logger.log(`[SpeedSensorClient] Scheduling reconnect in ${delay}ms (attempt ${attemptLabel})`);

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
      this.logger.error(`[SpeedSensorClient] Reconnection failed: ${error.message}`);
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
        this.logger.warn(`[SpeedSensorClient] Failed to unsubscribe: ${e.message}`);
      }
    }
    if (generation !== this.connectionGeneration) return;

    if (this.peripheral) {
      try {
        await disconnectPeripheral(this.peripheral);
      } catch (e) {
        this.logger.warn(`[SpeedSensorClient] Failed to disconnect: ${e.message}`);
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
      wheelRevolutions: this.wheelRevolutions,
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
    this.wheelRevolutions = 0;
    if (this.characteristic) {
      this.characteristic.removeListener('data', this.onSpeedDataBound);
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
