import {CyclingPowerService} from './services/cycling-power/index.js'; // Import the CPS implementation so we can notify power changes.
import {CyclingSpeedAndCadenceService} from './services/cycling-speed-and-cadence/index.js'; // Import CSC service for wheel/crank updates.
import {BleServer} from '../../util/ble-server.js'; // Base helper that wires our bleno services together.
import {HeartRateService} from './services/heart-rate/index.js'; // Import HR service to forward heart rate metrics.

export const DEFAULT_NAME = 'GymnasticonV2';

export function createServices({ includeHeartRate = true } = {}) { // Factory that builds the standard Gymnasticon service list.
  const services = [
    new CyclingPowerService(), // Cycling Power Service (UUID 1818).
    new CyclingSpeedAndCadenceService(), // Cycling Speed and Cadence Service (UUID 1816).
  ];
  if (includeHeartRate) { // Teaching note: only include HR when we intend to rebroadcast it.
    services.push(new HeartRateService()); // Heart Rate Service (UUID 180d).
  }
  return services;
}

export {DEFAULT_STARTUP_TIMEOUT_MS, STARTUP_TIMEOUT_CODE} from '../../util/ble-startup.js';

export class GymnasticonServer extends BleServer {
  constructor(bleno, name = DEFAULT_NAME, options = {}) {
    const services = createServices({ includeHeartRate: options.includeHeartRate }); // Instantiate services before handing them to the base BleServer.
    super(bleno, name, services, { startupTimeoutMs: options.startupTimeoutMs, adapter: options.adapter });

    this.cpsService = services.find(service => service.uuid === '1818'); // Cache the CPS instance for quick lookups.
    this.cscService = services.find(service => service.uuid === '1816'); // Cache the CSC instance so we can update features dynamically.
    this.hrService = services.find(service => service.uuid === '180d'); // Cache the HR service to forward sensor data efficiently.
    this.cscCapabilities = { supportWheel: true, supportCrank: true }; // Track which optional CSC fields we currently advertise.
  }

  updateHeartRate(hr) { // Push heart rate notifications to subscribed clients.
    if (!this.hrService) { // Bail out silently if the service has been removed or failed to initialize.
      return;
    }
    this.hrService.updateHeartRate(hr); // Delegate encoding to the service implementation.
  }

  updatePower(payload) { // Broadcast a Cycling Power Service measurement.
    if (!this.cpsService) { // Skip when CPS is unavailable.
      return;
    }
    this.cpsService.updateMeasurement(payload); // Let the CPS service handle characteristic encoding.
  }

  ensureCscCapabilities(capabilities) { // Update the CSC feature characteristic when wheel support toggles.
    if (!this.cscService) { // No CSC service means nothing to update.
      return;
    }
    const wheel = !!capabilities?.supportWheel; // Normalize wheel capability to a boolean.
    const crank = !!capabilities?.supportCrank; // Normalize crank capability likewise.
    if (wheel === this.cscCapabilities.supportWheel && crank === this.cscCapabilities.supportCrank) { // Skip when the feature bits are unchanged.
      return;
    }
    this.cscCapabilities = { supportWheel: wheel, supportCrank: crank }; // Persist the new capability state.
    this.cscService.ensureCapabilities(this.cscCapabilities); // Tell the CSC service to refresh its feature characteristic.
  }

  updateCsc(measurement) { // Forward CSC measurement payloads to the characteristic.
    if (!this.cscService) { // Skip if CSC is disabled.
      return;
    }
    this.cscService.updateMeasurement(measurement); // Delegate BLE encoding to the service.
  }

}

