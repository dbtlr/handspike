import { maxInventoryBytes } from './schema.js';

// Shared verbatim between the Agent and the Hub. Only arguments carry recipe data.
export const inspection = `
account_path=$PATH
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
field() { printf '%s\\000' "$@"; }
readout() { value=$("$@") || value=; field "$value"; }

# A failed stat can mean missing search permission or a loop. Only ENOENT is absence.
missing() {
  error=$(ls -d "$1" 2>&1) && return 1
  case "$error" in *": No such file or directory") return 0;; *) return 1;; esac
}

# Find batches names as arguments. Neither word splitting nor a line parser sees a name.
scan() {
  if [ -d "$1" ] && [ -x "$1" ] && [ -r "$1" ]; then
    if find -H "$1" -mindepth 1 -maxdepth 1 -exec /bin/sh -c '
      for file do
        if [ -f "$file" ] && [ -x "$file" ]; then
          kind=$0; if [ "$kind" = directory ]; then kind=executable; fi
          printf "%s\\000%s\\000" "$kind" "$file"
        elif [ -d "$file" ]; then
          case "$file" in
            *.app) printf "application\\000%s\\000" "$file";;
            *) if [ "$0" = directory ]; then printf "directory\\000%s\\000" "$file"; fi;;
          esac
        elif [ ! -e "$file" ]; then
          kind=unresolved
          if [ "$0" = path ]; then kind=unresolved-path; fi
          printf "%s\\000%s\\000" "$kind" "$file"
        fi
      done
    ' "$2" {} +; then
      field read "$1"
      return
    fi
  elif missing "$1"; then
    field absent "$1"
    return
  fi
  field unknown "$1"
  if [ "$2" = path ]; then field gap "$1"; fi
}

writable() {
  if [ -d "$2" ]; then
    if [ -w "$2" ] && [ -x "$2" ]; then field "$1" yes; else field "$1" no; fi
  elif [ -e "$2" ] || missing "$2"; then
    field "$1" no
  else
    field "$1" unknown
  fi
}

executable() { [ -f "$1" ] && [ -x "$1" ]; }
readable() { [ -f "$1" ] && [ -r "$1" ]; }

# Never launch the Apple git shim before establishing a toolchain. It could
# trigger an interactive install. Ignore overrides such as DEVELOPER_DIR.
developer_tools() {
  tools=no
  if [ "$platform" = Darwin ]; then
    tools=unknown
    if developer=$(env -i PATH="$PATH" LC_ALL=C "/usr/bin/xcode-select" -p 2>&1); then
      if executable "$developer/usr/bin/clang" ||
         executable "$developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang"; then
        tools=yes
      fi
    else
      case "$developer" in
        *"unable to get active developer directory"*)
          if missing "/Library/Developer/CommandLineTools" && missing "/Applications/Xcode.app"; then
            tools=no
          fi;;
      esac
    fi
  fi
  field xcode-tools "$tools"

  git=unknown
  if [ "$platform" = Darwin ] && [ "$tools" != yes ]; then
    git=$tools
  elif executable "/usr/bin/git"; then
    if version=$(env -i PATH="$PATH" LC_ALL=C "/usr/bin/git" --version); then
      case "$version" in "git version "[0-9]*) git=yes;; esac
    fi
  elif missing "/usr/bin/git"; then
    git=no
  fi
  field git "$git"
}

# A brew launcher can be account-writable. Inspect its supporting tree instead
# of executing a discovered script or asking it to update itself.
homebrew() {
  brew=no
  for tree in "/opt/homebrew" "/usr/local/Homebrew" "/home/linuxbrew/.linuxbrew/Homebrew" "$HOME/.linuxbrew/Homebrew"; do
    if executable "$tree/bin/brew" && readable "$tree/Library/Homebrew/brew.sh" && readable "$tree/Library/Homebrew/brew.rb"; then
      brew=yes
      break
    elif ! missing "$tree"; then
      brew=unknown
    fi
  done
  field homebrew "$brew"
}

software() {
  remaining=$account_path:
  while [ -n "$remaining" ]; do
    entry=\${remaining%%:*}
    remaining=\${remaining#*:}
    case "$entry" in
      /*) ;;
      '') entry=$PWD;;
      *) entry=$PWD/$entry;;
    esac
    scan "$entry" path
  done
  for dir in "/usr/bin" "/bin" "/usr/sbin" "/sbin" "/usr/local/bin" "/usr/local/sbin" \\
    "/opt/homebrew/bin" "/opt/homebrew/sbin" "/home/linuxbrew/.linuxbrew/bin" \\
    "/opt/local/bin" "/snap/bin" "$HOME/bin" "$HOME/.local/bin" "$HOME/.cargo/bin" "$HOME/.bun/bin"; do
    scan "$dir" executable
  done
  for dir in "/opt" "/opt/homebrew/Cellar" "/usr/local/Cellar" "/home/linuxbrew/.linuxbrew/Cellar"; do
    scan "$dir" directory
  done
  if [ "$platform" = Darwin ]; then
    for dir in "/Applications" "/Applications/Utilities" "/System/Applications" "/System/Applications/Utilities" "$HOME/Applications"; do
      scan "$dir" directory
    done
  fi
}
{
  platform=$(uname -s) || exit 1
  field inventory "$platform"
  if [ "$platform" = Darwin ]; then
    readout sw_vers -productVersion
    readout uname -m
    readout sysctl -n machdep.cpu.brand_string
    readout sysctl -n hw.ncpu
    readout sysctl -n hw.memsize
  else
    release=$(awk '/^PRETTY_NAME=/ {sub(/^PRETTY_NAME="?/, ""); sub(/"$/, ""); print; exit}' "/etc/os-release")
    if [ -n "$release" ]; then field "$release"; else readout uname -r; fi
    readout uname -m
    readout awk -F ':[[:space:]]*' '
      /^model name/ { model=$2; exit }
      /^CPU implementer/ { maker=$2 }
      /^CPU part/ { part=$2 }
      END {
        if (model) print model
        else if (maker != "" && part != "") print "Implementer " maker ", part " part
      }
    ' "/proc/cpuinfo"
    readout getconf _NPROCESSORS_ONLN
    readout awk '/^MemTotal:/ {printf "%.0f", $2 * 1024}' "/proc/meminfo"
  fi
  readout id -un
  readout id -Gn
  readout df -Pk
  software
  developer_tools
  homebrew
  if [ "$platform" = Darwin ]; then writable writable:/opt/homebrew "/opt/homebrew"; fi
  for check do
    if [ "$platform" = Darwin ] && [ "$check" = writable:/opt/homebrew ]; then continue; fi
    case "$check" in
      writable:~*) writable "$check" "$HOME\${check#writable:\\~}";;
      writable:/*) writable "$check" "\${check#writable:}";;
    esac
  done
  field end
} 2>/dev/null | head -c ${maxInventoryBytes + 1}
`;
