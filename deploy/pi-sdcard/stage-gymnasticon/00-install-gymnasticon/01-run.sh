#!/bin/bash -e
# Stage script that prepares the pi-gen image with Gymnasticon, Node, Bluetooth
# helpers, watchdog, and systemd services so the flashed disk boots ready to ride.

NODE_VERSION=14.21.3  # Node.js build compatible with Pi Zero/Zero W (ARMv6)
NODE_SHASUM256=6f526790724dce3693eefdf7d23f2c82da4403dd76b9d4bbd384d733ea44a7f6
NODE_ARCHIVE="node-v${NODE_VERSION}-linux-armv6l.tar.xz"
NODE_URL="https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/${NODE_ARCHIVE}"
export GYMNASTICON_USER="${FIRST_USER_NAME:-pi}"  # inherited by on_chroot's child shell
export GYMNASTICON_GROUP="${FIRST_USER_NAME:-pi}" # keep npm install permissions aligned
BOOTFS_DIR="${ROOTFS_DIR}/boot" # Buster mounts the FAT boot partition here.
if [ -d "${ROOTFS_DIR}/boot/firmware" ]; then
  BOOTFS_DIR="${ROOTFS_DIR}/boot/firmware" # Bookworm moved the FAT partition here.
fi

# Download and extract Node.js into /opt/gymnasticon/node when missing.
if [ ! -x "${ROOTFS_DIR}/opt/gymnasticon/node/bin/node" ] ; then
  TMPD=$(mktemp -d)
  trap 'rm -rf $TMPD' EXIT
  curl --fail --location --output "$TMPD/node.tar.xz" "${NODE_URL}"
  printf '%s  %s\n' "$NODE_SHASUM256" "$TMPD/node.tar.xz" | sha256sum --check --strict -
  install -v -m 644 "$TMPD/node.tar.xz" "${ROOTFS_DIR}/tmp/node.tar.xz"
  on_chroot <<'NODE_EOF'
    mkdir -p /opt/gymnasticon/node
    cd /opt/gymnasticon/node
    tar --strip-components=1 -xJf /tmp/node.tar.xz
    chown -R "${GYMNASTICON_USER}:${GYMNASTICON_GROUP}" /opt/gymnasticon
    USER_NAME="${GYMNASTICON_USER:-pi}"
    USER_HOME="$(getent passwd "$USER_NAME" | cut -d: -f6)"
    [ -n "$USER_HOME" ] || USER_HOME="/home/$USER_NAME"
    echo "export PATH=/opt/gymnasticon/bin:/opt/gymnasticon/node/bin:\$PATH" >> "${USER_HOME}/.profile"
    echo "raspi-config nonint get_overlay_now || export PROMPT_COMMAND=\"echo  -e '\033[1m(rw-mode)\033[0m\c'\"" >> "${USER_HOME}/.profile"
    echo "overctl -s" >> "${USER_HOME}/.profile"
    # Python 3.11 (Bookworm) removes the 'rU' universal newline mode used by the bundled node-gyp.
    # Patch node-gyp in place so native modules build cleanly during npm install.
    find /opt/gymnasticon/node/lib/node_modules/npm/node_modules/node-gyp -type f -name '*.py' -print0 \
      | xargs -0 sed -i "s/'rU'/'r'/g"
NODE_EOF
fi

# Extract the bundled Gymnasticon source into /opt/gymnasticon/app.
install -v -m 644 files/gymnasticon-src.tar.gz "${ROOTFS_DIR}/tmp/gymnasticon-src.tar.gz"
on_chroot <<'APP_EOF'
  set -e
  APP_ROOT="/opt/gymnasticon/app"
  mkdir -p "${APP_ROOT}"
  tar -xzf /tmp/gymnasticon-src.tar.gz -C "${APP_ROOT}"
  chown -R "${GYMNASTICON_USER}:${GYMNASTICON_GROUP}" /opt/gymnasticon
  rm -f /tmp/gymnasticon-src.tar.gz
  ln -sf /etc/gymnasticon.json "${APP_ROOT}/gymnasticon.json"
  ln -sf /etc/gymnasticon.json /opt/gymnasticon/gymnasticon.json
APP_EOF

# Install production dependencies using the bundled Node runtime.
on_chroot <<'NPM_EOF'
  # Force a full PATH so node-gyp-build can always find a shell inside qemu-user
  su ${GYMNASTICON_USER} -c 'export PATH=/bin:/usr/bin:/usr/local/bin:/opt/gymnasticon/node/bin:/sbin:/usr/sbin:\$PATH; cd /opt/gymnasticon/app; CXXFLAGS="-std=gnu++14" npm install --production'
NPM_EOF

# Deploy helper scripts, services, and firmware/udev assets.
install -v -m 644 files/gymnasticon.json "${ROOTFS_DIR}/etc/gymnasticon.json"
install -d -m 755 "${ROOTFS_DIR}/opt/gymnasticon/bin"
install -v -m 755 files/gymnasticon-wrapper.sh "${ROOTFS_DIR}/opt/gymnasticon/bin/gymnasticon"
# Install the repository's canonical unit, then add only the image-specific
# unprivileged account settings. Manual installs use the same unit as root.
install -v -m 644 "${ROOTFS_DIR}/opt/gymnasticon/app/deploy/gymnasticon.service" "${ROOTFS_DIR}/etc/systemd/system/gymnasticon.service"
sed -i "/^WorkingDirectory=/a User=${GYMNASTICON_USER}\nGroup=${GYMNASTICON_GROUP}" "${ROOTFS_DIR}/etc/systemd/system/gymnasticon.service"
install -v -m 644 files/gymnasticon-mods.service "${ROOTFS_DIR}/etc/systemd/system/gymnasticon-mods.service"
install -v -m 755 files/gymnasticon-wifi-setup.sh "${ROOTFS_DIR}/usr/local/sbin/gymnasticon-wifi-setup.sh"
install -v -m 644 files/gymnasticon-wifi-setup.service "${ROOTFS_DIR}/etc/systemd/system/gymnasticon-wifi-setup.service"
install -v -m 644 files/gymnasticon-wifi.env.example "${BOOTFS_DIR}/gymnasticon-wifi.env.example"
install -d -m 755 "${ROOTFS_DIR}/opt/gymnasticon/bin"
install -v -m 755 files/gymnasticon-ssh-setup.sh "${ROOTFS_DIR}/usr/local/sbin/gymnasticon-ssh-setup.sh"
install -v -m 644 files/gymnasticon-ssh-setup.service "${ROOTFS_DIR}/etc/systemd/system/gymnasticon-ssh-setup.service"
install -v -m 644 files/gymnasticon-ssh.env.example "${BOOTFS_DIR}/gymnasticon-ssh.env.example"
install -d -m 755 "${ROOTFS_DIR}/lib/firmware/brcm"
install -v -m 644 files/firmware/brcm/BCM20702A1-0a5c-21e8.hcd "${ROOTFS_DIR}/lib/firmware/brcm/"
install -v -m 644 files/btusb.conf "${ROOTFS_DIR}/etc/modprobe.d/btusb.conf"
install -v -m 644 files/lockrootfs.service "${ROOTFS_DIR}/etc/systemd/system/lockrootfs.service"
install -v -m 644 files/bootfs-ro.service "${ROOTFS_DIR}/etc/systemd/system/bootfs-ro.service"
install -v -m 644 files/overlayfs.sh "${ROOTFS_DIR}/etc/profile.d/overlayfs.sh"
install -v -m 755 files/overctl "${ROOTFS_DIR}/usr/local/sbin/overctl"
install -v -m 644 files/watchdog.conf "${ROOTFS_DIR}/etc/watchdog.conf"
# Ensure onboard BT firmware exists in both /lib/firmware and the legacy /etc/firmware path.
# Copy from inside the target rootfs, never from the build host's /lib/firmware.
FW_NAME="BCM43430A1.hcd"
FW_SRC="${ROOTFS_DIR}/lib/firmware/brcm/${FW_NAME}"
if [ -f "${FW_SRC}" ]; then
    install -v -d -m 755 "${ROOTFS_DIR}/etc/firmware/brcm"
    install -v -m 644 "${FW_SRC}" "${ROOTFS_DIR}/etc/firmware/brcm/${FW_NAME}"
else
    echo "Skipping missing firmware ${FW_SRC}"
fi

# Detect availability of the miniuart BT overlay so we only turn on onboard BT when the dtbo exists (modern images).
MINIUART_OVERLAY="miniuart-bt"
ENABLE_MINIUART_BT=0
if [ -f "${BOOTFS_DIR}/overlays/${MINIUART_OVERLAY}.dtbo" ]; then
  ENABLE_MINIUART_BT=1
else
  echo "Skipping ${MINIUART_OVERLAY} overlay (dtbo missing in this release); relying on USB BT only."
fi

# Configure Bluetooth, watchdog, and system settings from inside the chroot.
ENABLE_MINIUART_BT=${ENABLE_MINIUART_BT} MINIUART_OVERLAY=${MINIUART_OVERLAY} on_chroot <<'CHROOT_EOF'
BOOT_DIR=/boot
[ -d /boot/firmware ] && BOOT_DIR=/boot/firmware
echo 'dtparam=watchdog=on' >> "${BOOT_DIR}/config.txt"
systemctl enable watchdog

systemctl enable bluetooth
systemctl start bluetooth
if [ "${ENABLE_MINIUART_BT}" = "1" ]; then
  systemctl enable hciuart || true
  systemctl start hciuart || true
fi
hciconfig hci0 up || true
hciconfig hci1 up || true

MODEL="$(tr -d '\0' </proc/device-tree/model 2>/dev/null || echo '')"
if echo "$MODEL" | grep -qiE 'raspberry pi 4|compute module 4|raspberry pi 3|raspberry pi zero 2'; then
  apt-get update
  apt-get install -y --no-install-recommends bluez bluez-firmware pi-bluetooth || true
  systemctl restart bluetooth || true
fi

systemctl enable gymnasticon
systemctl enable gymnasticon-mods
systemctl enable gymnasticon-wifi-setup.service
systemctl enable gymnasticon-ssh-setup.service
systemctl disable ssh >/dev/null 2>&1 || true

systemctl enable lockrootfs

dphys-swapfile swapoff
dphys-swapfile uninstall
systemctl disable dphys-swapfile.service
apt-get remove -y --purge logrotate fake-hwclock rsyslog

# No known default credentials: pi has no password unless configured from
# bootfs, and root is locked regardless of pi-gen's stage1 default.
usermod -p '!' root || passwd -l root || true
# '*' keeps password login disabled while still allowing public-key SSH auth.
usermod -p '*' "${FIRST_USER_NAME:-pi}" || true
rm -f /etc/systemd/system/getty@tty1.service.d/override.conf
systemctl daemon-reload

WIFI_COUNTRY=${WPA_COUNTRY:-US}
raspi-config nonint do_wifi_country "${WIFI_COUNTRY}" || true
rfkill unblock all || true
if [ -f "${BOOT_DIR}/cmdline.txt" ]; then
  sed -i -E 's/[[:space:]]*console=(ttyAMA0|serial0),[0-9]+//g' "${BOOT_DIR}/cmdline.txt"
fi
CHROOT_EOF

# Keep file capabilities off Node so the service's ambient caps survive exec.
# pi-gen drops CAP_SETFCAP inside on_chroot, so change this metadata on the host.
node_runtime="${ROOTFS_DIR:?}/opt/gymnasticon/node/bin/node"
if [ ! -f "$node_runtime" ]; then
  echo "Node runtime is missing: $node_runtime" >&2
  exit 1
fi
for capability_tool in getcap setcap; do
  if ! command -v "$capability_tool" >/dev/null 2>&1; then
    echo "Required capability tool is missing: $capability_tool" >&2
    exit 1
  fi
done
read_node_capabilities() {
  if ! node_file_caps="$(getcap "$node_runtime" 2>&1)"; then
    echo "Cannot read Node file capabilities: $node_file_caps" >&2
    return 1
  fi
  case "$node_file_caps" in
    ""|"$node_runtime "*=*) ;;
    *) echo "Cannot read Node file capabilities: $node_file_caps" >&2; return 1 ;;
  esac
}
read_node_capabilities
if [ -n "$node_file_caps" ] && ! setcap -r "$node_runtime"; then
  echo "Cannot remove Node file capabilities: $node_runtime" >&2
  exit 1
fi
read_node_capabilities
if [ -n "$node_file_caps" ]; then
  echo "Node file capabilities remain after removal: $node_file_caps" >&2
  exit 1
fi

# Systemd helper: if fewer than two HCIs exist at boot, restart hciuart and
# bring both adapters up. This avoids manual unplug/replug when a USB dongle
# races the onboard UART on Zero/Zero 2. It runs *before* Gymnasticon so a
# recovery restart of hciuart can never reset the radio while the app is
# scanning or connected, and it skips the recovery entirely when the adapters
# that are present are already up.
cat > "${ROOTFS_DIR}/etc/systemd/system/gymnasticon-bt-reprobe.service" <<'REPROBE'
[Unit]
Description=Ensure both Bluetooth HCIs are up for Gymnasticon
After=bluetooth.service hciuart.service systemd-udevd.service dev-ttyAMA0.device dev-ttyS0.device
Wants=bluetooth.service hciuart.service dev-ttyAMA0.device dev-ttyS0.device
# Ordered before the app: the recovery restart of hciuart must finish before
# Gymnasticon starts scanning or connecting.
Before=gymnasticon.service

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=30
ExecStart=/bin/sh -c '\
  if systemctl is-active --quiet gymnasticon; then \
    echo "[gymnasticon-bt-reprobe] Gymnasticon is running; leaving Bluetooth untouched"; \
    exit 0; \
  fi; \
  count=$(ls /sys/class/bluetooth 2>/dev/null | wc -l); \
  up=$(for h in /sys/class/bluetooth/hci*; do \
         [ -e "$h" ] || continue; \
         hciconfig "$(basename "$h")" 2>/dev/null | grep -q "UP RUNNING" && echo up; \
       done | wc -l); \
  if [ "$count" -ge 1 ] && [ "$up" -ge "$count" ]; then \
    echo "[gymnasticon-bt-reprobe] $count adapter(s) already up; nothing to do"; \
    exit 0; \
  fi; \
  modprobe btusb || true; \
  rfkill unblock all || true; \
  udevadm settle --timeout=15 || true; \
  for i in 1 2 3 4; do \
    if systemctl is-active --quiet gymnasticon; then \
      echo "[gymnasticon-bt-reprobe] Gymnasticon started; leaving the radio alone"; \
      exit 0; \
    fi; \
    count=$(ls /sys/class/bluetooth 2>/dev/null | wc -l); \
    up=$(for h in /sys/class/bluetooth/hci*; do \
           [ -e "$h" ] || continue; \
           hciconfig "$(basename "$h")" 2>/dev/null | grep -q "UP RUNNING" && echo up; \
         done | wc -l); \
    if [ "$count" -ge 1 ] && [ "$up" -ge "$count" ]; then \
      echo "[gymnasticon-bt-reprobe] $count adapter(s) up after $i attempt(s)"; \
      exit 0; \
    fi; \
    systemctl restart hciuart || true; \
    if [ ! -e /sys/class/bluetooth/hci0 ]; then \
      if command -v btuart >/dev/null 2>&1; then \
        btuart || true; \
      elif command -v hciattach >/dev/null 2>&1; then \
        DEV=/dev/ttyAMA0; \
        [ -e /dev/ttyS0 ] && DEV=/dev/ttyS0; \
        hciattach "$DEV" bcm43xx 921600 noflow || true; \
      fi; \
    fi; \
    printf "[gymnasticon-bt-reprobe] attempt %s, hci count=%s up=%s\n" "$i" "$count" "$up"; \
    sleep 2; \
  done; \
  hciconfig hci0 up || true; \
  hciconfig hci1 up || true; \
'

[Install]
WantedBy=multi-user.target
REPROBE

on_chroot <<'CHROOT_ENABLE'
systemctl enable gymnasticon-bt-reprobe.service
CHROOT_ENABLE

# Ensure the UART overlay lines remain in the read-only boot partition.
if [ -f "${BOOTFS_DIR}/config.txt" ] && [ "${ENABLE_MINIUART_BT}" = "1" ]; then
  grep -q '^enable_uart=1' "${BOOTFS_DIR}/config.txt" || printf '\nenable_uart=1\n' >> "${BOOTFS_DIR}/config.txt"
  grep -q "^dtoverlay=${MINIUART_OVERLAY}" "${BOOTFS_DIR}/config.txt" || printf "dtoverlay=${MINIUART_OVERLAY}\n" >> "${BOOTFS_DIR}/config.txt"
fi

install -v -m 644 files/motd "${ROOTFS_DIR}/etc/motd"
install -v -m 644 files/51-garmin-usb.rules "${ROOTFS_DIR}/etc/udev/rules.d/51-garmin-usb.rules"
