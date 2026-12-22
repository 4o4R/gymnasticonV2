# Build a Raspberry Pi Image

Use this guide to build Gymnasticon Raspberry Pi images on Linux. The build wraps Raspberry Pi `pi-gen`, applies the Gymnasticon image stage, and writes compressed `.img.xz` files suitable for flashing from Linux, Windows, or macOS.

## Requirements

- A Linux host, Windows 10/11 with WSL2, or a Mac running an x86_64 Linux VM.
- Docker Desktop 4.x or newer on Windows, with a real Linux WSL2 distribution
  (for example Ubuntu) and Docker Desktop WSL integration enabled for it.
- At least 15 GB of free space inside the Linux filesystem.
- The repository cloned inside the Linux filesystem.

On WSL, prefer a path like:

```text
\\wsl$\Ubuntu\home\<user>\gymnasticonV2
```

Avoid building from `/mnt/c/...`; `pi-gen` writes many small files and the NTFS bridge significantly slows the build.

### Building from a Mac

The supported Mac-hosted route is an x86_64 Ubuntu VM or remote x86_64 Linux
machine. Install Docker inside Linux, clone this repository onto the VM's Linux
filesystem, and run the same commands below. Do not clone into a macOS shared
folder; `pi-gen` needs Linux filesystem semantics, loop devices, and `binfmt`
support. Native Docker Desktop builds on macOS are not currently supported.

The build output still targets Raspberry Pi hardware. Copy the completed
`.img.xz` back to macOS and flash it with Raspberry Pi Imager or balenaEtcher.

## Prepare Docker

Confirm Docker is reachable:

```bash
docker info
```

If a previous `pi-gen` build left a stopped container behind, remove it:

```bash
docker ps -a | grep pigen_work
docker rm -v pigen_work
```

> **Buster builds on WSL2:** the host kernel's `sync()` syscall can wedge the
> build (processes stuck in `D` state) during debootstrap, package postinsts,
> and image export — qemu-user-static emulated syncs hang too because they pass
> `sync()` through to the host. `build.sh` neutralizes `sync()` during the build
> automatically: it patches the container's debootstrap, replaces `/bin/sync`
> and `/usr/bin/sync` in the rootfs with no-ops, and neutralizes the `sync` in
> pi-gen's `unmount_image()`. The shipped appliance image therefore contains a
> no-op `sync` (harmless; systemd flushes on shutdown). If a build ever wedges
> on a stuck `sync`, terminate the distro (`wsl --terminate Ubuntu`), restart the
> Docker daemon, remove the stale `pigen_work` container (`docker rm -v
> pigen_work`), and rerun.

## Build

From the repository root:

```bash
# Modern Bookworm image for Zero 2 W, Pi 3, Pi 4, Pi 400, and CM boards
GYM_CONFIG=config.bookworm bash scripts/build-pi-image.sh

# Legacy Buster image for Pi Zero / Zero W with a USB BLE dongle
GYM_CONFIG=config.buster bash scripts/build-pi-image.sh
```

Run both commands sequentially to build both release images. Each build recreates
the `pi-gen` workspace, so copy or publish the first artifact before starting the
second build.

Build time depends on the host, network, and current OS packages. Under ARM
emulation, repeated kernel and initramfs generation can push a modern Bookworm
build well beyond an hour. Check the build log and CPU activity during quiet
compression steps before treating the build as stalled.

## Output

Completed images and checksums are written under:

```text
deploy/pi-sdcard/pi-gen/deploy/
```

Expected image names:

- `Gymnasticon-modern-*.img.xz`
- `Gymnasticon-legacy-*.img.xz`

Copy an image to your Windows downloads folder if needed:

```bash
cp deploy/pi-sdcard/pi-gen/deploy/Gymnasticon-modern-*.img.xz /mnt/c/Users/James/Downloads/
```

Flash the `.img.xz` with Raspberry Pi Imager, balenaEtcher, or `dd`.

## First-Boot Customization

Before first boot, open the FAT partition named `bootfs`. This is normally the
only partition macOS displays; the Linux root partition is intentionally hidden.
The same FAT partition is mounted at `/boot/firmware` on Bookworm and `/boot` on
Buster.

Images ship with **no default password**, no console autologin, and SSH
disabled. At the top level of `bootfs`, optionally add:

- `gymnasticon-wifi.env` for Wi-Fi credentials (copy `gymnasticon-wifi.env.example`).
- `gymnasticon.json` for bike-specific Gymnasticon settings.
- `gymnasticon-ssh.env` to opt into SSH (copy `gymnasticon-ssh.env.example`,
  set `SSH_ENABLE=1`, and provide an `SSH_AUTHORIZED_KEY` or `SSH_PASSWORD`).
  The helper applies it on every boot, so it keeps working with the read-only
  overlay root.

## First Boot

Expect **one automatic reboot** on the first boot of a freshly flashed image.
`lockrootfs.service` enables the read-only overlay root and reboots once; the
second boot comes up with the overlay active. If you need to keep the root
filesystem writable, create an empty file named `no_read_only` on `bootfs`
before the first boot (both `/boot/no_read_only` and `/boot/firmware/no_read_only`
are honoured) and the overlay is skipped.

After first boot the image remounts `bootfs` read-only (`bootfs-ro.service`) to
protect the FAT partition from corruption. To change its files, edit the card on
another computer, or remount it temporarily as root (`sudo mount -o remount,rw
/boot/firmware` on Bookworm or `sudo mount -o remount,rw /boot` on Buster).
Files on `bootfs` are re-read on **every** boot:

- `gymnasticon-wifi-setup.service` applies `gymnasticon-wifi.env` each boot, so
  editing the SSID or passphrase on the card is enough to change networks.
- `gymnasticon-ssh-setup.service` applies `gymnasticon-ssh.env` each boot.
- `gymnasticon-mods.service` copies `gymnasticon.json` to
  `/etc/gymnasticon.json` each boot when the file exists. That means the copy on
  `bootfs` is the source of truth: editing `/etc/gymnasticon.json` on the running
  Pi is overwritten at the next boot while `bootfs/gymnasticon.json` is present.
  Remove the file from `bootfs` if you prefer to manage `/etc/gymnasticon.json`
  on the running system, or keep editing it on the card.

The service reads `/etc/gymnasticon.json`; the image's defaults live in
`deploy/pi-sdcard/stage-gymnasticon/00-install-gymnasticon/files/gymnasticon.json`.
Manual installs and upgrades do not overwrite an existing `/etc/gymnasticon.json`.

On the appliance image, run standalone hardware commands with `sudo`. The
installed systemd service supplies its Bluetooth capabilities automatically.

## Release Checklist

Images ship without a default password, console autologin, or SSH enabled. SSH
can be opted into per boot from `gymnasticon-ssh.env` on `bootfs`.

Before publishing an image:

1. Verify the SHA256 checksum.
2. Flash the image to fresh media.
3. Boot on the target Pi family.
4. Confirm `sudo systemctl status gymnasticon`.
5. Pair a training app with `GymnasticonV2`.
6. Save the service log if anything behaves unexpectedly.

## Publish a GitHub Release

Build both supported images into a dedicated asset directory:

```bash
scripts/build-release-images.sh release-assets
```

After testing the images and pushing the matching Git tag, create or update the
GitHub release with both images and their checksums:

```bash
scripts/create-release-from-image.sh v3.5.0 release-assets
```

Add `--draft` to create a draft release. The uploader verifies every checksum
before publishing and refuses to create a release unless its tag already exists
on GitHub.
