# Card Games

A two-player card game site with no server. Browsers connect directly (WebRTC through PeerJS) using a 4-letter room code, or you can play a bot offline.

## Run locally

```bash
cd ~/Desktop/"Card Game" && python3 -m http.server 8123
```

Then open http://localhost:8123. Run the tests at `/tests.html` (rules) and `/net-tests.html` (networking with a fake network, plus bots).

## Layout

| File | What it is |
|---|---|
| `js/games/speed.js` | Speed rules only: `createGame`, `applyAction`, `viewFor`. No DOM, no network. |
| `js/bots/speed-bot.js` | Speed bot (easy, medium or hard). Sees only what a player sees. |
| `js/net.js` | Room codes, host and guest sessions, latency measurement, fairness delay. |
| `js/local.js` | Offline session against a bot. |
| `js/main.js`, `index.html` | Plain debug UI. Replace these with the real UI. |

To add a game, add `js/games/<game>.js` with the same exports as `speed.js` and, if needed, `js/bots/<game>-bot.js`. The network and bot sessions don't change.

## How online play works

The person who clicks **Create game** is the host. Their browser holds the real game state and checks every move. The guest sends moves and receives their own view of the table, never the host's hand.

Fairness: the host measures the round-trip time to the guest every 2 s and holds the host's own moves for that long (capped at 300 ms). That way both players have the same reaction window.

## Hosting

Upload this folder as-is to any static host (GitHub Pages, Netlify, Cloudflare Pages). There is nothing to build.
