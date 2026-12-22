import {CscSensorClient, CADENCE_MODE} from '../util/csc-sensor-client.js';

/**
 * Generic BLE Cycling Speed and Cadence (CSC 0x1816 / 0x2a5b) cadence sensor client.
 * Emits 'stats' with crankRevolutions, revolutionsSinceLastEvent,
 * timeSinceLastEvent, cadenceRpm (whole RPM) and timestamp.
 */
export class CadenceSensorClient extends CscSensorClient {
  constructor(noble, options = {}) {
    super(noble, options, CADENCE_MODE);
  }

  onCadenceData(data) {
    this.handleNotification(data);
  }
}