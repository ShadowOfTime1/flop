# flop

My tooling for running a FLOP Network validator on Testnet (`flop_testnet`).

The node itself is set up strictly from the official docs:

- prep kit and host check: https://docs.flop.network/testnet-validator-prep/
- network identity, bootnodes, spec checksum: https://docs.flop.network/networks/testnet
- releases (chain spec, node kit, validator bundle): https://github.com/flop-labs/network/releases

This repo only holds the small things around it.

## scripts/check.sh

The prep kit host check in one command. It takes a finalized block a few blocks below the local
head, compares its hash with the public RPC and prints genesis, health, peer ID and the UTC time,
which is what the operator application asks for.

```sh
./scripts/check.sh
```

Needs `curl` and `jq`, and the node RPC on `127.0.0.1:9944`.

## notify/

A Telegram bot that watches the node and tells me when something is wrong:

- one or more nodes (`NODES`, e.g. Testnet and a Devnet rehearsal on the same host)
- container stopped or RPC not answering
- zero peers
- finalized height behind the public RPC by more than `MAX_LAG` blocks
- finality not moving for `STALL_SEC` seconds
- recovery after any of the above
- new comments from others (my own are skipped), label changes and state changes on my operator application issue and any others I list
- `flop validator join` phase changes, read from `.join-status.json`

`/help` lists the commands (they also show up in the Telegram command menu). `/status` returns the current state. `/digest` returns a daily digest (common finalized hash per node vs the reference, uptime and restarts, peer ID, disk; with `VALIDATOR` set, also whether that validator is in the active set and how many blocks it prepared in 24 h), and `DIGEST_HOURS` sends it on a schedule. The bot also warns when free disk drops below `DISK_MIN_FREE_PCT`, and with `VALIDATOR` set, when the validator leaves the active set or prepares no blocks for about 20 expected turns (at least 30 minutes). Over a rolling 6 h window it also compares the blocks the validator prepared with its share of finalized blocks (using the active set size of each 5-minute interval) and warns below half of that. It also checks each own block against the finalized chain and reports how many were lost (replaced by another block), with an alert above 20% over 6 h. `RELEASES` and `IMAGES` announce new GitHub releases (and new assets in them) and new `v*` image tags on ghcr.io. `DIGEST_AT` sends the digest daily at a fixed UTC time. With `WATCHDOG` set, the bot restarts a node container that has fallen at least 60 blocks behind the reference finalized head and is not catching up for three checks in a row (30 s apart). It never acts in the first 10 minutes after a container start or when the reference is unreachable, waits 15 minutes between restarts, and stops after 3 restarts in 6 hours with an alert. Before each restart it saves per-thread state and kernel stacks, after it the last hour of node logs, under `incidents/` in the bot directory. `WATCHDOG_DRY=1` only alerts and collects. With `FRIENDS` set, every 15 minutes the bot reads every 5th finalized block and checks whether each listed validator signed its AlephBFT finality proof, on our node and on the reference. If over the last hour a validator that signs at least half of the proofs on the reference is in 20 points fewer of ours, the bot warns that the direct link between the two nodes is broken; the digest shows both shares over 24 h. The bot answers only the first chat that sends `/start`.

Setup:

1. Create a bot with @BotFather.
2. `mkdir -p ~/flop/notify && cp notify/.env.example ~/flop/notify/.env && chmod 600 ~/flop/notify/.env`,
   then put the token in it.
3. Fill in `notify/flop-notify.service`, copy it to `/etc/systemd/system/` and run
   `sudo systemctl enable --now flop-notify`.
4. Send `/start` to the bot.

Node.js 24+, no dependencies. Issue watching uses an authenticated `gh` CLI.

## Notes

- Testnet is early and unscored. Expect resets.
- Nothing here touches keys. Never commit seeds, keystores, `account.json`, `.env` or node keys.

## tools/validator-rank.mjs

Block production of every active validator over the last N hours, read from your own node's RPC: canonical blocks each validator authored and the share of its fair expectation (per BABE epoch, the epoch's blocks divided by the active set size). Lost blocks and missed slots both lower the share. No dependencies, Node 18+.

```
node tools/validator-rank.mjs [hours=24] [rpc=http://127.0.0.1:9944] [ss58 to highlight]
```

It reads about 2 x 3600 x hours RPC results, so point it at your own node rather than a public endpoint.
