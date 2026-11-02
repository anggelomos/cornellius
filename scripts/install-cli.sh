#!/bin/bash
# Installs the cornellius CLI as ~/.local/bin/cornellius on lomos-local (decision 40). The wrapper calls Node by an
# absolute path (mise's shim when there is one), because the Grok bot's shell may not have the same PATH.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
node="$HOME/.local/share/mise/shims/node"
[ -x "$node" ] || node="$(command -v node)"
mkdir -p "$HOME/.local/bin"
target="$HOME/.local/bin/cornellius"
cat > "$target" <<WRAPPER
#!/bin/sh
# The Cornellius CLI; installed by $repo/scripts/install-cli.sh
exec "$node" "$repo/src/cli.ts" "\$@"
WRAPPER
chmod 755 "$target"
echo "Installed $target (node: $node)"
