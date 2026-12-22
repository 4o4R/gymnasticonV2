import {EventEmitter} from 'events';
import {loadDependency, toDefaultExport} from './optional-deps.js';

const antModule = loadDependency('gd-ant-plus', '../stubs/gd-ant-plus.cjs', import.meta);
const DefaultAnt = toDefaultExport(antModule);
const FORWARDED_EVENTS = ['read', 'error', 'startup', 'shutdown'];
const CLOSE_FALLBACK_MS = 2000;

class DynamicAntStick extends EventEmitter {
  constructor(Ant = DefaultAnt) {
    super();
    this.Ant = Ant;
    this.stick = null;
    this.opened = false;
    this.closing = null;
    this.finishClose = null;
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

  open() {
    if (this.opened && this.stick) {
      return true;
    }
    const stick = this.selectStick();
    if (!stick) {
      return false;
    }
    this.stick = stick;
    for (const event of FORWARDED_EVENTS) {
      if (typeof stick.on === 'function') {
        stick.on(event, (...args) => {
          if (event === 'shutdown' && this.finishClose) {
            // gd-ant-plus removes the device from USBDriver.deviceInUse just
            // after emitting shutdown; release the next open after that stack.
            setImmediate(this.finishClose);
          }
          this.emit(event, ...args);
        });
      }
    }
    let opened;
    try {
      opened = stick.open();
    } catch (error) {
      this.stick = null;
      this.opened = false;
      this.emit('error', error);
      return false;
    }
    if (opened === false) {
      this.stick = null;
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
      this.finishClose = null;
      if (this.stick === stick) {
        this.stick = null;
      }
      if (this.closing === done) {
        this.closing = null;
      }
      resolveClose(released);
    };
    this.finishClose = () => finish(true);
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
    timer = setTimeout(() => finish(false), CLOSE_FALLBACK_MS);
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
  return new DynamicAntStick(options.Ant || DefaultAnt);
}

export {DynamicAntStick};
