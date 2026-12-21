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
