// Speed — pure rules engine. No DOM, no networking.
//
// Every game module exports the same shape so the network layer can stay generic:
//   id, name, createGame(rng), applyAction(state, player, action, rng), viewFor(state, player)
//
// Setup (52 cards):
//   each player: 6 in hand + 14 in draw pile          = 40
//   two side (replacement) piles of 5                 = 10
//   two center piles, 1 card each                     =  2
// Play: no turns. A card may go on a center pile if its rank is one above or
// below the top card (Ace connects to both 2 and King). Hands refill to 6.
// When both players press "stuck", one card flips from each side pile onto the
// center piles. When side piles run out, the center piles are shuffled into new
// side piles.
// Ending: when a player has no cards left in hand or draw pile, play stops and
// the game enters the "slap" phase. That player slaps a center pile to claim the
// win; the other player can't slap and can't play.

export const id = 'speed';
export const name = 'Speed';
export const playerCount = 2;

export const HAND_SIZE = 6;
const SUITS = ['♠', '♥', '♦', '♣'];
const RANK_LABELS = [null, 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

export function cardLabel(card) {
  return card ? RANK_LABELS[card.rank] + card.suit : '—';
}

function makeDeck() {
  const deck = [];
  let n = 0;
  for (const suit of SUITS) {
    for (let rank = 1; rank <= 13; rank++) deck.push({ id: n++, rank, suit });
  }
  return deck;
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function fits(card, top) {
  if (!card || !top) return false;
  const d = Math.abs(card.rank - top.rank);
  return d === 1 || d === 12; // 12 = Ace <-> King wrap
}

export function createGame(rng = Math.random) {
  const deck = shuffle(makeDeck(), rng);
  const deal = (n) => deck.splice(0, n);
  return {
    players: [0, 1].map(() => ({ hand: deal(HAND_SIZE), draw: deal(20 - HAND_SIZE) })),
    sides: [deal(5), deal(5)],
    center: [deal(1), deal(1)],
    stuck: [false, false],
    phase: 'play', // 'play' → 'slap' → 'over'
    finisher: null, // who ran out of cards first
    winner: null,
    rematch: [false, false], // a new game starts once both players ask
    flips: 0,
    score: [0, 0], // games won in this match; carried over by rematch
  };
}

function refillHand(pl) {
  while (pl.hand.length < HAND_SIZE && pl.draw.length) pl.hand.push(pl.draw.pop());
}

// Flip one card from each side pile onto the center. Rebuild side piles from
// the center (shuffled) if either one is empty.
function flip(state, rng) {
  if (state.sides[0].length === 0 || state.sides[1].length === 0) {
    const pool = shuffle([...state.center[0], ...state.center[1], ...state.sides[0], ...state.sides[1]], rng);
    const half = Math.ceil(pool.length / 2);
    state.sides = [pool.slice(0, half), pool.slice(half)];
    state.center = [[], []];
  }
  for (const i of [0, 1]) {
    const card = state.sides[i].pop();
    if (card) state.center[i].push(card);
  }
  state.stuck = [false, false];
  state.flips++;
}

export function hasMove(state, p) {
  const tops = state.center.map((pile) => pile.at(-1));
  return state.players[p].hand.some((c) => tops.some((t) => fits(c, t)));
}

// Returns { ok: true, event? } or { ok: false, error }.
// Mutates state only when ok.
// Actions can come from the other player's browser, so never trust their shape.
export function applyAction(state, p, action, rng = Math.random) {
  if (p !== 0 && p !== 1) return { ok: false, error: 'Not a player' };
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
    return { ok: false, error: 'Bad action' };
  }

  if (action.type === 'rematch') {
    if (state.phase !== 'over') return { ok: false, error: 'Game still in progress' };
    if (state.rematch[p]) return { ok: false, error: 'Already asked for a rematch' };
    state.rematch[p] = true;
    if (!(state.rematch[0] && state.rematch[1])) return { ok: true, event: 'rematch-request' };
    const score = state.score;
    Object.assign(state, createGame(rng), { score });
    return { ok: true, event: 'rematch' };
  }

  if (state.phase === 'over') return { ok: false, error: 'Game is over' };

  if (action.type === 'slap') {
    if (state.phase !== 'slap') return { ok: false, error: 'Nothing to slap yet' };
    if (p !== state.finisher) return { ok: false, error: 'Only the player who ran out can slap' };
    state.winner = p;
    state.phase = 'over';
    state.score[p]++;
    return { ok: true, event: 'win' };
  }

  if (state.phase === 'slap') return { ok: false, error: 'Slap the pile!' };

  if (action.type === 'play') {
    if (action.pile !== 0 && action.pile !== 1) return { ok: false, error: 'No such pile' };
    const pl = state.players[p];
    const idx = pl.hand.findIndex((c) => c.id === action.cardId);
    if (idx < 0) return { ok: false, error: 'That card is not in your hand' };
    const pile = state.center[action.pile];
    const card = pl.hand[idx];
    // Most common rejection in real play: opponent changed the pile first.
    if (!fits(card, pile.at(-1))) return { ok: false, error: 'Too slow — that pile changed' };

    pl.hand.splice(idx, 1);
    pile.push(card);
    refillHand(pl);
    state.stuck = [false, false];
    if (pl.hand.length === 0 && pl.draw.length === 0) {
      state.phase = 'slap';
      state.finisher = p;
      return { ok: true, event: 'slap-start' };
    }
    return { ok: true, event: 'play' };
  }

  if (action.type === 'stuck') {
    state.stuck[p] = !state.stuck[p]; // press again to take it back
    if (state.stuck[0] && state.stuck[1]) {
      flip(state, rng);
      return { ok: true, event: 'flip' };
    }
    return { ok: true, event: 'stuck' };
  }

  return { ok: false, error: `Unknown action: ${action.type}` };
}

// What player p is allowed to see.
export function viewFor(state, p) {
  const me = state.players[p];
  const opp = state.players[1 - p];
  const tops = state.center.map((pile) => pile.at(-1));
  return {
    game: id,
    hand: me.hand.map((c) => ({ ...c, fits: tops.map((t) => fits(c, t)) })),
    drawCount: me.draw.length,
    opponent: { handCount: opp.hand.length, drawCount: opp.draw.length },
    center: state.center.map((pile) => ({ top: pile.at(-1) ?? null, count: pile.length })),
    sides: state.sides.map((s) => s.length),
    stuck: { you: state.stuck[p], opponent: state.stuck[1 - p] },
    phase: state.phase,
    finisher: state.finisher === null ? null : state.finisher === p ? 'you' : 'opponent',
    winner: state.winner === null ? null : state.winner === p ? 'you' : 'opponent',
    rematch: { you: state.rematch[p], opponent: state.rematch[1 - p] },
    score: { you: state.score[p], opponent: state.score[1 - p] },
  };
}

// For tests: every card must exist exactly once.
export function allCardIds(state) {
  return [
    ...state.players.flatMap((pl) => [...pl.hand, ...pl.draw]),
    ...state.sides.flat(),
    ...state.center.flat(),
  ].map((c) => c.id);
}
