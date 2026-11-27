#!/usr/bin/env bash
# Host check from the FLOP Testnet validator prep kit: compare a finalized block
# on the local node with the public RPC and print the values the application asks for.
set -euo pipefail

LOCAL=${LOCAL_RPC:-http://127.0.0.1:9944}
PUBLIC=${PUBLIC_RPC:-https://testnet.flop.network/}
BACK=${BACK:-5}

call() {
  curl -fsS "$1" -H 'content-type: application/json' \
    -d "{\"id\":1,\"jsonrpc\":\"2.0\",\"method\":\"$2\",\"params\":${3:-[]}}" | jq -r .result
}

fin=$(call "$LOCAL" chain_getFinalizedHead)
head=$(( $(call "$LOCAL" chain_getHeader "[\"$fin\"]" | jq -r .number) ))
h=$(( head - BACK ))
local_hash=$(call "$LOCAL" chain_getBlockHash "[$h]")
public_hash=$(call "$PUBLIC" chain_getBlockHash "[$h]")

echo "utc: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "genesis: $(call "$LOCAL" chain_getBlockHash '[0]')"
echo "health: $(call "$LOCAL" system_health | jq -c .)"
echo "peer_id: $(call "$LOCAL" system_localPeerId)"
echo "finalized_head: $head"
echo "check_height: $h"
echo "local_hash:  $local_hash"
echo "public_hash: $public_hash"
[ "$local_hash" = "$public_hash" ] && echo "match: yes" || { echo "match: NO"; exit 1; }
