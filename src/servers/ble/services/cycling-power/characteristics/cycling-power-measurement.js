import {Characteristic} from '../../../bleno-deps.js'; // grab the shared bleno exports via our centralized helper so every characteristic finds the right stub

const FLAG_HASCRANKDATA = (1<<5);
const CRANK_TIMESTAMP_SCALE = 1024; // convert seconds into the BLE spec's 1/1024th of a second resolution

/**
 * Bluetooth LE GATT Cycling Power Measurement Characteristic implementation.
 */
export class CyclingPowerMeasurementCharacteristic extends Characteristic {
  constructor() {
    super({
      uuid: '2a63',
      properties: ['notify'] // bleno auto-adds the 0x2902 CCCD for notify characteristics.
    })
  }

  /**
   * Notify subscriber (e.g. Zwift) of new Cycling Power Measurement.
   * @param {object} measurement - new cycling power measurement.
   * @param {number} measurement.power - current power (watts)
	 * @param {object} [measurement.crank] - last crank event.
   * @param {number} measurement.crank.revolutions - revolution count at last crank event.
   * @param {number} measurement.crank.timestamp - timestamp at last crank event.
   */
  updateMeasurement({ power, crank }) {
    let flags = 0;

    const value = Buffer.alloc(8);
    const safePower = Number.isFinite(power)
      ? Math.max(-32768, Math.min(32767, Math.round(power)))
      : 0;
    value.writeInt16LE(safePower, 2);
    let offset = 4;

    // include crank data if provided
    if (crank) {
      const revolutions16bit = crank.revolutions & 0xffff;
      // Teaching note: integrateKinematics() stores timestamps in whole seconds so
      // we multiply by 1024 here to match the CPS requirement of 1/1024s units.
      const timestamp16bit = Math.round(crank.timestamp * CRANK_TIMESTAMP_SCALE) & 0xffff;
      value.writeUInt16LE(revolutions16bit, offset); offset += 2;
      value.writeUInt16LE(timestamp16bit, offset); offset += 2;
      flags |= FLAG_HASCRANKDATA;
    }

    value.writeUInt16LE(flags, 0);

    // Teaching note: only notify the populated bytes (flags + power when no
    // crank data is present) so the payload length matches the flag bits.
    if (this.updateValueCallback) {
      this.updateValueCallback(value.slice(0, offset))
    }
  }
}
