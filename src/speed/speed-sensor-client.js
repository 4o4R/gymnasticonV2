import {CscSensorClient, SPEED_MODE} from '../util/csc-sensor-client.js';

/**
 * Generic BLE Cycling Speed and Cadence (CSC 0x1816 / 0x2a5b) speed sensor client.
 * Emits 'stats' with wheelRevolutions, revolutionsSinceLastEvent,
 * timeSinceLastEvent, speedMps and timestamp.
 */
export class SpeedSensorClient extends CscSensorClient {
  constructor(noble, options = {}) {
    super(noble, options, SPEED_MODE);
  }

  onSpeedData(data) {
    this.handleNotification(data);
  }
}