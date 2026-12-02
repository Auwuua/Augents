# install-slug.sh — shell mirror of src/install-slug.ts.
#
# Source this file after $PROJECT_ROOT is set:
#
#   source "$PROJECT_ROOT/setup/lib/install-slug.sh"
#   label=$(launchd_label)        # com.nanoclaw-v2-<slug>
#   unit=$(systemd_unit)          # nanoclaw-v2-<slug>
#   image=$(container_image_base) # nanoclaw-agent-v2-<slug>
#
# NANOCLAW_INSTALL_ID overrides the slug. Otherwise hash the resolved
# deployment path, or use the legacy checkout path when none is configured.

_nanoclaw_deployment_root() {
  local root="${NANOCLAW_DEPLOYMENT_ROOT:-}"
  if [ -z "$root" ]; then
    printf '%s' "$1"
    return
  fi
  case "$root" in
    /*) ;;
    *) root="$(pwd -P)/$root" ;;
  esac

  # Match Node's path.resolve lexically, including paths that do not exist yet
  # and symlink components that must keep their original names.
  local remaining="${root#/}" component resolved=""
  while [ -n "$remaining" ]; do
    component="${remaining%%/*}"
    case "$component" in
      ''|.) ;;
      ..) resolved="${resolved%/*}" ;;
      *) resolved="$resolved/$component" ;;
    esac
    if [ "$remaining" = "$component" ]; then break; fi
    remaining="${remaining#*/}"
  done
  printf '%s' "${resolved:-/}"
}

_nanoclaw_install_slug() {
  local override="${NANOCLAW_INSTALL_ID:-}"
  if [ -n "$override" ]; then
    case "$override" in
      [!abcdefghijklmnopqrstuvwxyz0123456789]*|*[!abcdefghijklmnopqrstuvwxyz0123456789_-]*)
        printf '%s\n' 'NANOCLAW_INSTALL_ID must be 1-32 chars of [a-z0-9_-] starting alphanumeric' >&2
        return 1
        ;;
    esac
    if [ "${#override}" -gt 32 ]; then
      printf '%s\n' 'NANOCLAW_INSTALL_ID must be 1-32 chars of [a-z0-9_-] starting alphanumeric' >&2
      return 1
    fi
    printf '%s' "$override"
    return
  fi
  local root
  root="$(_nanoclaw_deployment_root "${NANOCLAW_PROJECT_ROOT:-${PROJECT_ROOT:-$PWD}}")" || return
  if command -v shasum >/dev/null 2>&1; then
    printf '%s' "$root" | shasum | cut -c 1-8
  elif command -v sha1sum >/dev/null 2>&1; then
    printf '%s' "$root" | sha1sum | cut -c 1-8
  else
    # Fallback: hash the path with something deterministic-ish. Not ideal —
    # but shasum is present on every modern macOS/Linux, so this is just
    # belt-and-braces against a truly minimal system.
    printf '%s' "$root" | od -An -tx1 | tr -d ' \n' | cut -c 1-8
  fi
}

launchd_label() {
  local slug
  slug=$(_nanoclaw_install_slug) || return
  printf 'com.nanoclaw-v2-%s' "$slug"
}

systemd_unit() {
  local slug
  slug=$(_nanoclaw_install_slug) || return
  printf 'nanoclaw-v2-%s' "$slug"
}

container_image_base() {
  local slug
  slug=$(_nanoclaw_install_slug) || return
  printf 'nanoclaw-agent-v2-%s' "$slug"
}
