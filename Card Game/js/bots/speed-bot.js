// Speed bot. Sees only what a player sees (viewFor) plus what it remembers.
//
// Every bot module exports the same shape:
//   levels, createBot(level, overrides?) -> {
//     decide(view) -> action | null,   what to do right now
//     thinkMs(view) -> number,         how long before it looks again
//     onEvent?(event),                 hear game events (e.g. rematch resets memory)
//     interrupts?: string[]            events that should cut a pending look short
//   }
//
// Brains, from simplest to smartest:
//   simple   plays any card that fits
//   planner  picks the play that sets up the longest chain of its own plays,
//            then fires the rest of the chain quickly (it already planned it)
//   shark    planner + remembers every card it has seen, and prefers leaving
//            piles on ranks the opponent is unlikely to hold

// Easy and Medium differ only in timing. Hard is faster again and plans chains,
// firing the follow-up cards of a chain quicker (chainSpeed), like a person who
// has already spotted the run.
export const levels = {
  easy:   { name: 'Easy',   brain: 'simple',  reactMs: 2000, jitterMs: 700, missChance: 0.2,  chainSpeed: 1,   slapMs: 1200, slapJitterMs: 400 },
  medium: { name: 'Medium', brain: 'simple',  reactMs: 1300, jitterMs: 450, missChance: 0.1,  chainSpeed: 1,   slapMs: 800,  slapJitterMs: 250 },
  hard:   { name: 'Hard',   brain: 'planner', reactMs: 950,  jitterMs: 300, missChance: 0.05, chainSpeed: 0.6, slapMs: 550,  slapJitterMs: 150 },
};

const fits = (a, b) => { const d = Math.abs(a - b); return d === 1 || d === 12; };
const around = (rank) => [rank === 1 ? 13 : rank - 1, rank === 13 ? 1 : rank + 1];
const jitter = (base, spread) => base + (Math.random() * 2 - 1) * spread;
const pickRandom = (arr) => arr[Math.floor(Math.random() * arr.length)];

// Longest run of plays from this hand onto these piles (hand ≤ 6, so brute force is fine).
function longestChain(hand, tops, depth = 0) {
  if (depth >= 6) return 0;
  let best = 0;
  for (let i = 0; i < hand.length; i++) {
    for (let p = 0; p < 2; p++) {
      if (!fits(hand[i], tops[p])) continue;
      const rest = hand.slice(0, i).concat(hand.slice(i + 1));
      const next = p === 0 ? [hand[i], tops[1]] : [tops[0], hand[i]];
      best = Math.max(best, 1 + longestChain(rest, next, depth + 1));
      if (best === hand.length) return best; // can't do better than playing everything
    }
  }
  return best;
}

export function createBot(level = 'medium', overrides = {}) {
  const cfg = { ...(levels[level] ?? levels.medium), ...overrides };
  const seen = new Map(); // card id -> rank, for every card this bot has laid eyes on
  let chaining = false;   // mid-way through a planned chain: next look is quicker

  function remember(view) {
    for (const c of view.hand) seen.set(c.id, c.rank);
    for (const p of view.center) if (p.top) seen.set(p.top.id, p.top.rank);
  }

  // How many cards of this rank could still be in the opponent's hand or the draw piles.
  function unseen(rank) {
    let n = 4;
    for (const r of seen.values()) if (r === rank) n--;
    return n;
  }

  function score(move, view) {
    const ranks = view.hand.map((c) => c.rank);
    const tops = view.center.map((p) => p.top?.rank);
    const i = view.hand.findIndex((c) => c.id === move.cardId);
    const rest = ranks.slice(0, i).concat(ranks.slice(i + 1));
    const next = move.pile === 0 ? [ranks[i], tops[1]] : [tops[0], ranks[i]];

    const chain = 1 + longestChain(rest, next);
    if (cfg.brain === 'planner') return { value: chain, chain };

    // shark: chain first, then keep options open, then deny the opponent
    const myOptions = rest.filter((r) => fits(r, next[0]) || fits(r, next[1])).length;
    const theirOptions = around(ranks[i]).reduce((sum, r) => sum + unseen(r), 0);
    return { value: chain * 10 + myOptions * 2 - theirOptions, chain };
  }

  return {
    interrupts: ['slap-start'],

    onEvent(event) {
      if (event === 'rematch') { seen.clear(); chaining = false; }
    },

    thinkMs(view) {
      if (view?.phase === 'slap') return jitter(cfg.slapMs, cfg.slapJitterMs);
      const base = jitter(cfg.reactMs, cfg.jitterMs);
      return chaining ? base * cfg.chainSpeed : base;
    },

    decide(view) {
      if (view.winner) return view.rematch?.opponent && !view.rematch?.you ? { type: 'rematch' } : null; // always up for another game
      if (view.phase === 'slap') return view.finisher === 'you' ? { type: 'slap' } : null;
      remember(view);

      const moves = [];
      for (const card of view.hand) card.fits.forEach((ok, pile) => ok && moves.push({ cardId: card.id, pile }));

      if (!moves.length) {
        chaining = false;
        return view.stuck.you ? null : { type: 'stuck' };
      }
      if (Math.random() < cfg.missChance) { chaining = false; return null; } // didn't spot it this time

      if (cfg.brain === 'simple') return { type: 'play', ...pickRandom(moves) };

      const scored = moves.map((m) => ({ m, ...score(m, view) }));
      const best = Math.max(...scored.map((s) => s.value));
      const choice = pickRandom(scored.filter((s) => s.value === best));
      chaining = choice.chain > 1;
      return { type: 'play', ...choice.m };
    },
  };
}
