#!/bin/bash
# One-time setup of the cornellius and cornellius_ro roles and the cornellius schema (see bootstrap-db.ts)
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/bootstrap-db.ts "$@"
