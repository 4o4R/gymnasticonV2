// Kernels with strict HCI_FILTER length checks (Linux 6.x) reject the 14-byte
// filter noble/bleno send with EINVAL; the socket then receives no events.
// struct hci_ufilter is padded to 16 bytes, which older kernels also accept.
const HCI_UFILTER_SIZE = 16;

export function patchHciFilterSize(hci) {
  const socket = hci?._socket;
  if (!socket || typeof socket.setFilter !== 'function' || socket.__gymnasticonFilterPatched) {
    return;
  }
  const originalSetFilter = socket.setFilter.bind(socket);
  socket.setFilter = (filter) => originalSetFilter(
    Buffer.isBuffer(filter) && filter.length < HCI_UFILTER_SIZE
      ? Buffer.concat([filter, Buffer.alloc(HCI_UFILTER_SIZE - filter.length)])
      : filter
  );
  socket.__gymnasticonFilterPatched = true;
  // If init already ran with the rejected filter, make the 1s dev-up poll redo the filter + init sequence.
  if (hci._isDevUp) {
    hci._isDevUp = null;
  }
}

// bleno's startAdvertising() sends the name only as a Shortened Local Name in the scan response,
// which Garmin devices don't list. Send it as a Complete Local Name, also in the advertisement when it fits.
const AD_TYPE_SHORT_NAME = 0x08;
const AD_TYPE_COMPLETE_NAME = 0x09;
const MAX_AD_LENGTH = 31;

export function patchCompleteLocalName(gap) {
  if (!gap || typeof gap.startAdvertising !== 'function' || typeof gap.startAdvertisingWithEIRData !== 'function' ||
    gap.__gymnasticonCompleteNamePatched) {
    return;
  }
  gap.__gymnasticonCompleteNamePatched = true;
  const originalStart = gap.startAdvertising;
  const originalStartWithEir = gap.startAdvertisingWithEIRData;
  let pendingName = null;
  gap.startAdvertising = function (name, serviceUuids) {
    pendingName = name ? Buffer.from(name) : null;
    try {
      return originalStart.call(this, name, serviceUuids);
    } finally {
      pendingName = null;
    }
  };
  gap.startAdvertisingWithEIRData = function (advertisementData, scanData, ...rest) {
    if (pendingName && Buffer.isBuffer(scanData) && scanData[0] === pendingName.length + 1 && scanData[1] === AD_TYPE_SHORT_NAME) {
      scanData = Buffer.from(scanData);
      scanData[1] = AD_TYPE_COMPLETE_NAME;
      const nameStructure = scanData.subarray(0, 2 + pendingName.length);
      if (Buffer.isBuffer(advertisementData) && advertisementData.length + nameStructure.length <= MAX_AD_LENGTH) {
        advertisementData = Buffer.concat([advertisementData, nameStructure]);
      }
    }
    return originalStartWithEir.call(this, advertisementData, scanData, ...rest);
  };
}

// NOBLE_MULTI_ROLE makes noble ignore ATT requests from peers so bleno can answer on its own
// links, but bleno never answers on links noble opened. An unanswered request (e.g. a bike's MTU
// exchange) hits the 30 s ATT timeout and the peer stops notifying.
const ATT_CID = 0x0004;
const ATT_OP_MTU_REQ = 0x02;
const ATT_OP_MTU_RESP = 0x03;
const ATT_ECODE_REQ_NOT_SUPP = 0x06;
const NOBLE_SERVER_MTU = 256; // matches the MTU noble requests itself

export function patchCentralAttRequests(Gatt) {
  if (!Gatt?.prototype || Gatt.prototype.__gymnasticonAttRequestsPatched) {
    return;
  }
  const originalOnAclStreamData = Gatt.prototype.onAclStreamData;
  Gatt.prototype.onAclStreamData = function patchedOnAclStreamData(cid, data) {
    const opcode = data?.[0];
    const isEcho = this._currentCommand && data.equals(this._currentCommand.buffer);
    // Even opcodes are requests; bit 6 marks commands, which take no response.
    if (process.env.NOBLE_MULTI_ROLE && cid === ATT_CID && !isEcho && opcode % 2 === 0 && !(opcode & 0x40)) {
      if (opcode === ATT_OP_MTU_REQ) {
        const response = Buffer.alloc(3);
        response.writeUInt8(ATT_OP_MTU_RESP, 0);
        response.writeUInt16LE(NOBLE_SERVER_MTU, 1);
        this.writeAtt(response);
      } else {
        this.writeAtt(this.errorResponse(opcode, 0x0000, ATT_ECODE_REQ_NOT_SUPP));
      }
      return;
    }
    return originalOnAclStreamData.call(this, cid, data);
  };
  Gatt.prototype.__gymnasticonAttRequestsPatched = true;
}

// bleno's HCI layer also sees the links noble opens on a shared radio, and processLeConnComplete
// stores every new handle as bleno's main link. After a bike (re)connect, bleno then ignores the
// watch's disconnect and never advertises again. Only adopt handles where we are the peripheral.
const LE_ROLE_PERIPHERAL = 1;

export function patchPeripheralMainHandle(hci) {
  if (!hci || typeof hci.processLeConnComplete !== 'function' || hci.__gymnasticonMainHandlePatched) {
    return;
  }
  hci.__gymnasticonMainHandlePatched = true;
  const original = hci.processLeConnComplete;
  hci.processLeConnComplete = function (status, data) {
    const previous = this._mainHandle;
    const result = original.call(this, status, data);
    if (data?.readUInt8?.(2) !== LE_ROLE_PERIPHERAL) {
      this._mainHandle = previous;
    }
    return result;
  };
}

// noble asks for a 7.5-15 ms interval on links it opens. On a single radio that also serves a
// Garmin (150 ms supervision timeout) the controller misses the Garmin's slots and drops it.
// The bike only notifies at ~2 Hz, so request 30-50 ms instead.
const LE_CREATE_CONN = [0x01, 0x0d, 0x20, 0x19];
const CONN_INTERVAL_MIN = 0x0018; // 30 ms (1.25 ms units)
const CONN_INTERVAL_MAX = 0x0028; // 50 ms

export function patchCentralConnInterval(hci) {
  const socket = hci?._socket;
  if (!socket || typeof socket.write !== 'function' || socket.__gymnasticonConnIntervalPatched) {
    return;
  }
  const originalWrite = socket.write.bind(socket);
  socket.write = (data) => {
    if (Buffer.isBuffer(data) && data.length === 29 && LE_CREATE_CONN.every((b, i) => data[i] === b)) {
      data = Buffer.from(data);
      data.writeUInt16LE(CONN_INTERVAL_MIN, 17);
      data.writeUInt16LE(CONN_INTERVAL_MAX, 19);
    }
    return originalWrite(data);
  };
  socket.__gymnasticonConnIntervalPatched = true;
}

// The peripheral link is opened by the Garmin, which picks a 150 ms supervision timeout; sharing
// the radio with the bike link, it still drops occasionally. Ask it for the same 30-50 ms interval
// and a 4 s timeout (L2CAP Connection Parameter Update Request), and log what it uses.
const L2CAP_SIGNALING_CID = 0x0005;
const CONN_PARAM_UPDATE_REQ = 0x12;
const CONN_PARAM_UPDATE_RSP = 0x13;
const SUPERVISION_TIMEOUT = 400; // 4 s (10 ms units)
const CONN_PARAM_REQUEST_DELAY_MS = 3000; // after the central's GATT discovery

export function buildConnParamUpdateRequest(identifier) {
  const req = Buffer.alloc(12);
  req.writeUInt8(CONN_PARAM_UPDATE_REQ, 0);
  req.writeUInt8(identifier, 1);
  req.writeUInt16LE(8, 2);
  req.writeUInt16LE(CONN_INTERVAL_MIN, 4);
  req.writeUInt16LE(CONN_INTERVAL_MAX, 6);
  req.writeUInt16LE(0, 8);
  req.writeUInt16LE(SUPERVISION_TIMEOUT, 10);
  return req;
}

export function patchPeripheralLink(hci, {log = console.log, delayMs = CONN_PARAM_REQUEST_DELAY_MS} = {}) {
  if (!hci || typeof hci.on !== 'function' || hci.__gymnasticonPeripheralLinkPatched) {
    return;
  }
  hci.__gymnasticonPeripheralLinkPatched = true;

  let identifier = 0;
  let peripheralHandle = null;
  let timer = null;
  hci.on('leConnComplete', (status, handle, role, _addressType, address, interval, latency, timeout) => {
    if (status !== 0 || role !== 1) {
      return;
    }
    peripheralHandle = handle;
    log(`[ble-link] central ${address} connected: interval=${interval}ms latency=${latency} timeout=${timeout}ms`);
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (peripheralHandle !== handle || typeof hci.queueAclDataPkt !== 'function') {
        return;
      }
      identifier = (identifier % 255) + 1;
      hci.queueAclDataPkt(handle, L2CAP_SIGNALING_CID, buildConnParamUpdateRequest(identifier));
    }, delayMs);
    timer.unref?.();
  });
  hci.on('leConnUpdateComplete', (status, handle, interval, latency, timeout) => {
    if (handle === peripheralHandle) {
      log(`[ble-link] central link updated: status=${status} interval=${interval}ms latency=${latency} timeout=${timeout}ms`);
    }
  });
  hci.on('aclDataPkt', (handle, cid, data) => {
    if (handle === peripheralHandle && cid === L2CAP_SIGNALING_CID && data?.[0] === CONN_PARAM_UPDATE_RSP && data.length >= 6) {
      log(`[ble-link] central ${data.readUInt16LE(4) === 0 ? 'accepted' : 'rejected'} the connection parameter request`);
    }
  });
  hci.on('disconnComplete', (handle, reason) => {
    if (handle === peripheralHandle) {
      peripheralHandle = null;
      clearTimeout(timer);
      log(`[ble-link] central disconnected: reason=0x${reason.toString(16).padStart(2, '0')}`);
    }
  });
}
