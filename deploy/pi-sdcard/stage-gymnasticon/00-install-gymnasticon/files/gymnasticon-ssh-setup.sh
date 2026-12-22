#!/bin/bash
set -euo pipefail

LOG_TAG="[gymnasticon-ssh]"
BOOT_DIR="/boot"
[ -d /boot/firmware ] && BOOT_DIR="/boot/firmware"
CONFIG_FILE="${BOOT_DIR}/gymnasticon-ssh.env"
USER_NAME="${GYMNASTICON_USER:-pi}"

log() {
  echo "${LOG_TAG} $*"
}

trim_value() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

load_user_overrides() {
  if [ ! -r "$CONFIG_FILE" ]; then
    return
  fi
  local line key value quote decoded number=0
  while IFS= read -r line || [ -n "$line" ]; do
    number=$((number + 1))
    line="$(trim_value "${line%$'\r'}")"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" != *=* ]]; then
      log "Invalid SSH setting at line $number; expected KEY=value."
      return 1
    fi
    key="$(trim_value "${line%%=*}")"
    key="${key#export }"
    case "$key" in
      SSH_ENABLE|SSH_PASSWORD|SSH_AUTHORIZED_KEY) ;;
      *) log "Unsupported SSH setting at line $number."; return 1 ;;
    esac
    value="$(trim_value "${line#*=}")"
    quote="${value:0:1}"
    if [[ "$quote" == \" || "$quote" == \' ]]; then
      if [ "${#value}" -lt 2 ] || [ "${value: -1}" != "$quote" ]; then
        log "Unclosed quoted SSH value at line $number."
        return 1
      fi
      value="${value:1:${#value}-2}"
      if [ "$quote" = '"' ]; then
        decoded=""
        while [ -n "$value" ]; do
          character="${value:0:1}"; value="${value:1}"
          if [[ "$character" == \\ && "${value:0:1}" == [\"\$\`\\] ]]; then
            character="${value:0:1}"; value="${value:1}"
          fi
          decoded+="$character"
        done
        value="$decoded"
      fi
    fi
    printf -v "$key" '%s' "$value"
  done < "$CONFIG_FILE"
}

main() {
  SSH_ENABLE="${SSH_ENABLE:-0}"
  SSH_PASSWORD="${SSH_PASSWORD:-}"
  SSH_AUTHORIZED_KEY="${SSH_AUTHORIZED_KEY:-}"

  if [ -r "$CONFIG_FILE" ]; then
    load_user_overrides
  fi

  if [ "$SSH_ENABLE" != "1" ]; then
    systemctl disable ssh >/dev/null 2>&1 || true
    # This unit is ordered Before=ssh.service; waiting for a blocking stop or
    # restart here deadlocks until systemd's job timeout. Queue it asynchronously.
    systemctl --no-block stop ssh >/dev/null 2>&1 || true
    log "SSH is disabled; create ${CONFIG_FILE} with SSH_ENABLE=1 on bootfs to enable it."
    exit 0
  fi

  if ! id -u "$USER_NAME" >/dev/null 2>&1; then
    log "User ${USER_NAME} does not exist; cannot enable SSH."
    return 1
  fi

  HOME_DIR="$(getent passwd "$USER_NAME" | cut -d: -f6)"
  if [ -z "$HOME_DIR" ]; then
    log "Unable to resolve home directory for ${USER_NAME}."
    return 1
  fi

  if [ -n "$SSH_PASSWORD" ]; then
    printf '%s:%s\n' "$USER_NAME" "$SSH_PASSWORD" | chpasswd
    log "Applied the SSH password from bootfs."
  fi

  if [ -n "$SSH_AUTHORIZED_KEY" ]; then
    install -d -m 700 -o "$USER_NAME" -g "$USER_NAME" "${HOME_DIR}/.ssh"
    printf '%s\n' "$SSH_AUTHORIZED_KEY" > "${HOME_DIR}/.ssh/authorized_keys"
    chown "$USER_NAME:$USER_NAME" "${HOME_DIR}/.ssh/authorized_keys"
    chmod 600 "${HOME_DIR}/.ssh/authorized_keys"
    log "Installed the authorized SSH key from bootfs."
    if [ -z "$SSH_PASSWORD" ]; then
      # A shadow entry beginning with '!' makes OpenSSH reject even public-key
      # authentication. '*' disables password login but permits SSH keys.
      usermod -p '*' "$USER_NAME"
      log "Unlocked ${USER_NAME} for key-only SSH login (password login remains disabled)."
    fi
  fi

  if [ -z "$SSH_AUTHORIZED_KEY" ] && [ -z "$SSH_PASSWORD" ]; then
    log "WARNING: SSH is enabled but neither SSH_AUTHORIZED_KEY nor SSH_PASSWORD is configured; the account remains locked."
  fi

  systemctl enable ssh >/dev/null 2>&1 || true
  # Avoid a blocking restart while ordered Before=ssh.service; the queued job
  # starts ssh after this unit exits, with the password/key already applied.
  systemctl --no-block restart ssh 2>/dev/null || systemctl --no-block restart sshd 2>/dev/null || true
  log "SSH enabled for ${USER_NAME} from bootfs configuration."
}

main "$@"
