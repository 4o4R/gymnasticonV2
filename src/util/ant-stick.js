import {EventEmitter} from 'events';
import {loadDependency, toDefaultExport} from './optional-deps.js';

let defaultAnt = null;
const FORWARDED_EVENTS = ['read', 'error', 'startup', 'shutdown'];
const CLOSE_FALLBACK_MS = 2000;
const stickListeners = new WeakMap();

function getDefaultAnt() {
  if (!defaultAnt) {
    defaultAnt = toDefaultExport(loadDependency('gd-ant-plus', '../stubs/gd-ant-plus.cjs', import.meta));
  }
  return defaultAnt;
}

function attachStickListeners(dynamic, stick) {
  const handlers = new Map();
  for (const event of FORWARDED_EVENTS) {
    if (typeof stick.on !== 'function') {
      continue;
    }
    const handler = (...args) => {
      if (dynamic.stick !== stick) {
        return;
      }
      if (event === 'shutdown' && dynamic.finishClose) {
        // gd-ant-plus removes the device from USBDriver.deviceInUse just
        // after emitting shutdown; release the next open after that stack.
        setImmediate(dynamic.finishClose);
      }
      dynamic.emit(event, ...args);
    };
    stick.on(event, handler);
    handlers.set(event, handler);
  }
  stickListeners.set(stick, handlers);
}

function detachStickListeners(stick) {
  const handlers = stickListeners.get(stick);
  if (!handlers) {
    return;
  }
  if (typeof stick.removeListener === 'function') {
    for (const [event, handler] of handlers) {
      stick.removeListener(event, handler);
    }
  }
  stickListeners.delete(stick);
}

class DynamicAntStick extends EventEmitter {
  constructor(Ant, options = {}) {
    super();
    this.Ant = Ant || getDefaultAnt();
    this.stick = null;
    this.opened = false;
    this.closing = null;
    this.finishClose = null;
    this.closeFallbackMs = Number.isFinite(options.closeFallbackMs) && options.closeFallbackMs >= 0
      ? options.closeFallbackMs
      : CLOSE_FALLBACK_MS;
  }

  probe(StickClass) {
    if (typeof StickClass !== 'function') {
      return null;
    }
    let candidate;
    try {
      candidate = new StickClass();
    } catch (_error) {
      return null;
    }
    try {
      return candidate.is_present() ? candidate : null;
    } catch (_error) {
      return null;
    }
  }

  selectStick() {
    return this.probe(this.Ant?.GarminStick3) || this.probe(this.Ant?.GarminStick2);
  }

  is_present() {
    if (this.opened && this.stick) {
      return true;
    }
    return Boolean(this.selectStick());
  }

  probePresence() {
    if (!this.opened || !this.stick) {
      return false;
    }
    const stick = this.stick;
    const driverClass = [this.Ant?.GarminStick3, this.Ant?.GarminStick2].find((candidate) => {
      if (typeof candidate !== 'function') {
        return false;
      }
      try {
        return stick instanceof candidate;
      } catch (_error) {
        return false;
      }
    });
    if (driverClass && typeof driverClass.listDevices === 'function') {
      try {
        const matches = driverClass.listDevices((device) => {
          const descriptor = device && device.deviceDescriptor;
          return Boolean(descriptor) &&
            descriptor.idVendor === stick.idVendor &&
            descriptor.idProduct === stick.idProduct;
        });
        return Array.isArray(matches) && matches.length > 0;
      } catch (_error) {
        // Fall through to the driver instance probe.
      }
    }
    if (typeof stick.getDevices === 'function') {
      try {
        const devices = stick.getDevices();
        return Array.isArray(devices) && devices.length > 0;
      } catch (_error) {
        return false;
      }
    }
    return false;
  }

  reset() {
    if (!this.opened || !this.stick || typeof this.stick.reset !== 'function') {
      return false;
    }
    this.stick.reset();
    return true;
  }

  open() {
    if (this.opened && this.stick) {
      return true;
    }
    const stick = this.selectStick();
    if (!stick) {
      return false;
    }
    this.stick = stick;
    attachStickListeners(this, stick);
    let opened;
    try {
      opened = stick.open();
    } catch (error) {
      detachStickListeners(stick);
      if (this.stick === stick) {
        this.stick = null;
      }
      this.opened = false;
      this.emit('error', error);
      return false;
    }
    if (opened === false) {
      detachStickListeners(stick);
      if (this.stick === stick) {
        this.stick = null;
      }
      this.opened = false;
      return false;
    }
    this.opened = true;
    return true;
  }

  write(message) {
    if (!this.opened || !this.stick) {
      throw new Error('ANT+ stick is not open');
    }
    return this.stick.write(message);
  }

  close() {
    if (this.closing) {
      return this.closing;
    }
    const stick = this.stick;
    if (!stick) {
      this.opened = false;
      return Promise.resolve(true);
    }
    this.opened = false;
    let resolveClose;
    let settled = false;
    let timer = null;
    let finishClose = null;
    const done = new Promise(resolve => {
      resolveClose = resolve;
    });
    const finish = (released = true) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      detachStickListeners(stick);
      if (this.finishClose === finishClose) {
        this.finishClose = null;
      }
      if (this.stick === stick) {
        this.stick = null;
      }
      if (this.closing === done) {
        this.closing = null;
      }
      resolveClose(released);
    };
    finishClose = () => finish(true);
    this.finishClose = finishClose;
    this.closing = done;
    if (typeof stick.on !== 'function') {
      try {
        stick.close?.();
      } catch (_error) {
        finish(false);
        return done;
      }
      finish(true);
      return done;
    }
    timer = setTimeout(() => finish(false), this.closeFallbackMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    try {
      stick.close();
    } catch (_error) {
      finish(false);
    }
    return done;
  }
}

export function createAntStick(options = {}) {
  return new DynamicAntStick(options.Ant || getDefaultAnt(), options);
}

export {DynamicAntStick};
