// Offline session: you (player 0) against a bot (player 1). Same interface as
// HostSession/GuestSession — act(action) plus onView/onReject/onStatus handlers —
// so the UI doesn't care whether the opponent is a person or a bot.

export class LocalBotSession {
  constructor(game, bot, handlers) {
    this.game = game;
    this.bot = bot;
    this.h = handlers;
    this.state = game.createGame();
    this.timer = null;
  }

  start(botName = 'Bot') {
    this.h.onNames?.(botName);
    this.h.onStatus(`Playing ${botName}`);
    this.#broadcast();
  }

  act(action) {
    this.#apply(0, action);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.stopped = true;
  }

  #apply(player, action) {
    const res = this.game.applyAction(this.state, player, action);
    if (!res.ok) {
      if (player === 0) this.h.onReject(res.error);
      return;
    }
    this.#broadcast(res.event);
  }

  #broadcast(event) {
    this.bot.onEvent?.(event);
    // Some moments (like the slap race) need a fresh reaction, not a look that was already pending.
    if (event && this.bot.interrupts?.includes(event)) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.h.onView(this.game.viewFor(this.state, 0), event);
    this.#scheduleBot();
  }

  // The bot looks at the table after a human-like delay. A pending look isn't
  // reset by new changes, so a fast player can't stall the bot forever.
  #scheduleBot() {
    if (this.timer || this.stopped) return;
    // After the game the bot only needs to wake up to answer a rematch request.
    if (this.state.winner !== null && !this.state.rematch[0]) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const view = this.game.viewFor(this.state, 1);
      const action = this.bot.decide(view);
      if (action) this.#apply(1, action);
      else if (view.phase === 'play' && view.hand.some((c) => c.fits.some(Boolean))) this.#scheduleBot(); // missed a move; look again
    }, Math.max(50, this.bot.thinkMs(this.game.viewFor(this.state, 1))));
  }
}
