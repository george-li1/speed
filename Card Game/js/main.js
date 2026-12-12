// UI wiring. The rules (games/), networking (net.js) and bots don't depend on this file.
import * as speed from './games/speed.js';
import { HostSession, GuestSession, cleanName } from './net.js';
import { LocalBotSession } from './local.js';
import * as speedBot from './bots/speed-bot.js';

const $ = (id) => document.getElementById(id);
const RANKS = [null, 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

let session = null;
let view = null;
let selectedId = null; // card lifted from hand
let pendingId = null;  // card sent, waiting for the result
let lastTops = [null, null];
let stuckSent = false;   // a Stuck press is on its way; ignore repeats until the table updates
let pendingTimer = null; // gives up on a move that never got an answer
let roomLabel = '';      // "Room ABCD" for online games, '' for bot games
const PENDING_TIMEOUT_MS = 4000;

// ---------- settings (saved in this browser) ----------
const settings = { hints: localStorage.getItem('speed.hints') !== 'off' };
const hintToggles = document.querySelectorAll('.hints-toggle');
function setHints(on) {
  settings.hints = on;
  localStorage.setItem('speed.hints', on ? 'on' : 'off');
  hintToggles.forEach((t) => (t.checked = on));
  render();
}
hintToggles.forEach((t) => {
  t.checked = settings.hints;
  t.addEventListener('change', () => { setHints(t.checked); t.blur(); }); // so Space goes to the game, not the switch
});

// ---------- session handlers ----------
// ---------- names ----------
const names = { me: 'Player', opponent: 'Opponent' };
const nameInput = $('name');
nameInput.value = localStorage.getItem('speed.name') ?? '';
const myName = () => cleanName(nameInput.value);
nameInput.addEventListener('input', () => localStorage.setItem('speed.name', nameInput.value));

// The opponent's name is on their name tag, so online the status line is just the room.
function updateStatus() {
  $('status').textContent = roomLabel || $('status').textContent;
}

function showNames() {
  // textContent only: names come from the other player and must never be treated as HTML
  $('myName').textContent = names.me;
  $('oppName').textContent = names.opponent;
}

const handlers = {
  onNames(opponent) {
    names.opponent = opponent;
    showNames();
    updateStatus();
    render();
  },
  onVersionMismatch() {
    const msg = 'You’re on different versions of the game — both of you refresh the page.';
    $('lobbyStatus').textContent = msg;
    $('status').textContent = msg;
    toast(msg, 5000);
  },
  onStatus(text) {
    if ($('table').hidden) $('lobbyStatus').textContent = text;
    else $('status').textContent = text;
  },
  onReject(error) {
    stuckSent = false;
    slap.sent = false; // a refused slap can be tried again
    clearTimeout(pendingTimer);
    toast(error);
    const refused = pendingId;
    pendingId = null;
    render();
    // Shake after render(): render() rebuilds the hand, which would drop the animation.
    const el = refused !== null && document.querySelector(`#hand [data-card="${refused}"]`);
    if (el) el.classList.add('shake');
  },
  onView(v, event) {
    view = v;
    stuckSent = false;
    if (event === 'flip') toast('New cards!');
    if (event === 'slap-start') {
      slap.sent = false;
      selectedId = null;
      toast(v.finisher === 'you' ? 'Out of cards — SLAP!' : `${names.opponent} is out!`);
    }
    if (event === 'rematch') { lastTops = [null, null]; selectedId = pendingId = null; }
    showTable();
    render();
  },
  onLatency(rtt, delay) {
    $('rtt').textContent = `${rtt} ms`;
    $('rtt').title = `Your moves are held ${delay} ms`;
  },
};

// ---------- rendering ----------
function cardEl(card, cls = '') {
  const el = document.createElement('div');
  if (!card) { el.className = `card empty ${cls}`; return el; }
  // Cards can come from the other player's browser: only accept known suits and ranks.
  const suit = ['♠', '♥', '♦', '♣'].includes(card.suit) ? card.suit : '?';
  const r = RANKS[card.rank] ?? '?';
  const red = suit === '♥' || suit === '♦';
  el.className = `card ${red ? 'red' : ''} ${cls}`;
  el.innerHTML = `<span class="corner tl">${r}<small>${suit}</small></span>
    <span class="pip">${suit}</span>
    <span class="corner br">${r}<small>${suit}</small></span>`;
  el.dataset.card = String(card.id);
  return el;
}

function setStack(el, countEl, n) {
  el.classList.toggle('empty', n === 0);
  el.classList.toggle('back', n > 0);
  el.classList.toggle('stack', n > 1);
  countEl.textContent = n;
}

function render() {
  if (!view) return;
  const hand = view.hand;
  if (!hand.some((c) => c.id === selectedId)) selectedId = null;
  if (!hand.some((c) => c.id === pendingId)) pendingId = null;
  const selected = hand.find((c) => c.id === selectedId);

  // Opponent
  $('oppHand').replaceChildren(...Array.from({ length: view.opponent.handCount }, () => {
    const b = document.createElement('div'); b.className = 'card back'; return b;
  }));
  setStack($('oppDraw'), $('oppDrawCount'), view.opponent.drawCount);
  $('oppStuck').hidden = !view.stuck.opponent;

  // Center
  view.center.forEach((p, i) => {
    const isNew = p.top && lastTops[i] !== null && p.top.id !== lastTops[i];
    const el = cardEl(p.top, isNew ? 'new' : '');
    const pile = $(`pile${i}`);
    pile.replaceChildren(el);
    pile.classList.toggle('target', settings.hints && !!selected?.fits[i]);
    pile.classList.toggle('dim', settings.hints && !!selected && !selected.fits[i]);
    lastTops[i] = p.top?.id ?? null;
    setStack($(`side${i}`), $(`side${i}Count`), view.sides[i]);
  });

  // My hand
  $('hand').replaceChildren(...hand.map((c, i) => {
    const el = cardEl(c, 'mine');
    if (settings.hints && c.fits.some(Boolean)) el.classList.add('fits');
    if (c.id === selectedId) el.classList.add('selected');
    if (c.id === pendingId) el.classList.add('pending');
    const key = document.createElement('span'); key.className = 'key'; key.textContent = i + 1;
    el.append(key);
    return el;
  }));
  setStack($('myDraw'), $('myDrawCount'), view.drawCount);

  // Stuck button
  const canMove = hand.some((c) => c.fits.some(Boolean));
  const stuck = $('stuck');
  stuck.classList.toggle('on', view.stuck.you);
  stuck.classList.toggle('nudge', settings.hints && !canMove && !view.stuck.you);
  stuck.textContent = view.stuck.you ? (view.stuck.opponent ? 'Flipping…' : 'Waiting…') : 'Stuck';

  // Slap race
  const slapping = view.phase === 'slap' && view.finisher === 'you';
  for (const i of [0, 1]) $(`pile${i}`).classList.toggle('slap', slapping);
  stuck.disabled = slapping || view.phase === 'over';

  // Game over + rematch (a new game starts once both players ask)
  $('over').hidden = !view.winner;
  const rematch = $('rematch');
  rematch.disabled = !!view.rematch?.you;
  rematch.textContent = view.rematch?.you
    ? `Waiting for ${names.opponent}…`
    : view.rematch?.opponent ? `${names.opponent} wants a rematch — play again` : 'Rematch';
  $('winner').textContent = view.winner === 'you' ? `${names.me} wins! 🎉` : view.winner ? `${names.opponent} wins` : '';

  renderScore();
}

// ---------- scoreboard: games won this match ----------
let lastScore = null;
function renderScore() {
  const s = view.score;
  // A host on an older version sends no score: show nothing rather than a wrong 0–0.
  const has = s && Number.isInteger(s.you) && Number.isInteger(s.opponent);
  for (const id of ['myScore', 'oppScore']) $(id).hidden = !has;
  document.querySelector('.match-score').hidden = !has;
  if (!has) return;

  const rows = [['myScore', 'msMe', s.you, lastScore?.you, s.you > s.opponent],
                ['oppScore', 'msOpp', s.opponent, lastScore?.opponent, s.opponent > s.you]];
  for (const [tagId, overId, n, before, leading] of rows) {
    const tag = $(tagId);
    tag.textContent = n;
    tag.classList.toggle('lead', leading);
    $(overId).textContent = n;
    $(overId).classList.toggle('lead', leading);
    if (before !== undefined && n > before) { // a win just happened: make the number pop
      tag.classList.remove('bump'); void tag.offsetWidth; tag.classList.add('bump');
    }
  }
  $('msMeName').textContent = names.me;
  $('msOppName').textContent = names.opponent;
  lastScore = { ...s };
}

function toast(text, ms = 1100) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}

function showTable() {
  $('lobby').hidden = true;
  $('table').hidden = false;
}

// ---------- actions ----------
function play(cardId, pile) {
  if (!session || pendingId !== null) return;
  pendingId = cardId;
  selectedId = null;
  render();
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    if (pendingId !== cardId) return;
    pendingId = null;
    toast('No answer — check your connection');
    render();
  }, PENDING_TIMEOUT_MS);
  session.act({ type: 'play', cardId, pile });
}

function pressStuck() {
  if (!session || stuckSent || view?.phase !== 'play') return;
  stuckSent = true;
  session.act({ type: 'stuck' });
}

function select(cardId) {
  if (pendingId !== null) return;
  selectedId = selectedId === cardId ? null : cardId;
  render();
}

function slap() {
  if (view?.phase !== 'slap' || slap.sent) return;
  if (view.finisher !== 'you') return toast(`${names.opponent} is out!`);
  slap.sent = true; // one slap per race; cleared on the next view
  session.act({ type: 'slap' });
}

function tryPile(i) {
  if (view?.phase === 'slap') return slap();
  if (selectedId === null) return toast('Pick a card first');
  const card = view.hand.find((c) => c.id === selectedId);
  if (!card.fits[i]) {
    const pileEl = $(`pile${i}`);
    pileEl.classList.remove('shake'); void pileEl.offsetWidth; pileEl.classList.add('shake');
    return;
  }
  play(selectedId, i);
}

// Pick a card, then a pile. (Clicking the picked card again puts it back.)
$('hand').addEventListener('click', (e) => {
  const el = e.target.closest('.card.mine');
  if (el) select(Number(el.dataset.card));
});
for (const i of [0, 1]) $(`pile${i}`).addEventListener('click', () => tryPile(i));
$('stuck').onclick = pressStuck;
$('rematch').onclick = () => session?.act({ type: 'rematch' });

document.addEventListener('keydown', (e) => {
  // Only text boxes keep their keys. A focused switch or button (e.g. just clicked Hints)
  // must not swallow the game's shortcuts.
  if (!view || $('table').hidden || e.target.matches?.('input:not([type=checkbox]), textarea')) return;
  if (e.repeat) { if (e.key === ' ') e.preventDefault(); return; } // holding a key must not repeat the action
  const n = Number(e.key);
  if (n >= 1 && n <= view.hand.length) select(view.hand[n - 1].id);
  else if (e.key === 'ArrowLeft' || e.key === 'a') tryPile(0);
  else if (e.key === 'ArrowRight' || e.key === 'd') tryPile(1);
  else if (e.key === ' ') { e.preventDefault(); view.phase === 'slap' ? slap() : pressStuck(); }
  else if (e.key === 'Escape') { selectedId = null; render(); }
});

// Back to menu: a reload is the simplest way to close peer connections cleanly.
const toMenu = () => (location.href = location.pathname);
$('leave').onclick = toMenu;
$('overMenu').onclick = toMenu;

// ---------- lobby ----------
const lobbyButtons = () => [$('create'), $('join'), $('bot')];
const lock = (on) => lobbyButtons().forEach((b) => (b.disabled = on));

$('create').onclick = async () => {
  lock(true);
  try {
    names.me = myName(); showNames();
    session = new HostSession(speed, handlers, names.me);
    const code = await session.start();
    const link = `${location.origin}${location.pathname}?code=${code}`;
    $('lobbyStatus').innerHTML = `Share this code<span class="code">${code}</span><span class="share">${link}</span><br>Waiting for player 2…`;
    roomLabel = `Room ${code}`;
    $('status').textContent = roomLabel;
    $('latency').hidden = false;
    $('fair').onchange = (e) => { session.fairness = e.target.checked; e.target.blur(); };
  } catch (err) {
    $('lobbyStatus').textContent = `Couldn’t create room: ${err.message ?? err}`;
    lock(false);
  }
};

$('joinForm').onsubmit = async (e) => {
  e.preventDefault();
  const code = $('code').value.trim();
  if (!code) return $('code').focus();
  lock(true);
  $('lobbyStatus').textContent = 'Connecting…';
  try {
    names.me = myName(); showNames();
    session = new GuestSession(handlers, names.me);
    await session.join(code);
    roomLabel = `Room ${code.toUpperCase()}`;
    updateStatus();
  } catch (err) {
    $('lobbyStatus').textContent = err.message ?? String(err);
    lock(false);
  }
};

// Bot level: remembered in this browser.
let botLevel = speedBot.levels[localStorage.getItem('speed.botLevel')] ? localStorage.getItem('speed.botLevel') : 'medium';
function showBotLevel() {
  for (const x of $('botLevel').children) x.classList.toggle('on', x.dataset.level === botLevel);
}
showBotLevel();
$('botLevel').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-level]');
  if (!b) return;
  botLevel = b.dataset.level;
  localStorage.setItem('speed.botLevel', botLevel);
  showBotLevel();
});
$('bot').onclick = () => {
  names.me = myName(); showNames();
  session = new LocalBotSession(speed, speedBot.createBot(botLevel), handlers);
  showTable();
  session.start(`${speedBot.levels[botLevel].name} Bot`);
};

// Join box: accepts a code typed in any case, pasted with spaces, or the whole share link,
// and keeps it to the 4 letters/digits of a code. (No maxlength: that would cut a paste
// like " ABCD" or a link short before it could be cleaned up.)
function extractCode(text) {
  const fromLink = String(text).match(/[?&]code=([A-Za-z0-9]+)/);
  return (fromLink ? fromLink[1] : String(text)).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
}
$('code').addEventListener('input', () => {
  const clean = extractCode($('code').value);
  if (clean !== $('code').value) $('code').value = clean;
});

// Share links: ?code=ABCD prefills the join box
const preset = new URLSearchParams(location.search).get('code');
if (preset) $('code').value = extractCode(preset);
