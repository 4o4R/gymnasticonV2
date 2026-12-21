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
