// Shared game logic. Used by the Node server (online play) and by the
// browser (bot mode runs fully on the player's device, zero server load).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PongGame = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const W = 800, H = 500;
  const PADDLE_W = 12, PADDLE_H = 90, INSET = 20, PADDLE_SPEED = 900;
  const BALL_R = 8, BALL_START = 380, BALL_MAX = 900, GROWTH = 1.05;
  const WIN_SCORE = 7, TICK = 1 / 60;
  const WAITING = 0, COUNT = 1, PLAY = 2, OVER = 3;

  const HALF = PADDLE_H / 2;
  const LEFT_FACE = INSET + PADDLE_W;
  const RIGHT_FACE = W - INSET - PADDLE_W;
  const MAX_STEP = PADDLE_SPEED * TICK;

  function create() {
    return {
      bx: W / 2, by: H / 2, vx: 0, vy: 0,
      p: [H / 2, H / 2],   // paddle centres
      t: [H / 2, H / 2],   // paddle targets (set by input)
      s: [0, 0],           // scores
      status: WAITING, cd: 0, winner: -1, dir: 1,
    };
  }

  function serve(g, dir) {
    g.bx = W / 2; g.by = H / 2; g.vx = 0; g.vy = 0;
    g.dir = dir; g.status = COUNT; g.cd = 1.5;
  }

  function start(g) {
    g.s[0] = g.s[1] = 0;
    g.p[0] = g.p[1] = g.t[0] = g.t[1] = H / 2;
    g.winner = -1;
    serve(g, Math.random() < 0.5 ? 1 : -1);
  }

  // Advances the game one fixed tick. Allocation-free.
  function step(g) {
    for (let i = 0; i < 2; i++) {
      let target = g.t[i];
      if (target < HALF) target = HALF; else if (target > H - HALF) target = H - HALF;
      const d = target - g.p[i];
      g.p[i] += d > MAX_STEP ? MAX_STEP : d < -MAX_STEP ? -MAX_STEP : d;
    }

    if (g.status === COUNT) {
      g.cd -= TICK;
      if (g.cd <= 0) {
        const a = Math.random() * 0.8 - 0.4;
        g.vx = Math.cos(a) * BALL_START * g.dir;
        g.vy = Math.sin(a) * BALL_START;
        g.status = PLAY;
      }
      return;
    }
    if (g.status !== PLAY) return;

    g.bx += g.vx * TICK;
    g.by += g.vy * TICK;

    if (g.by < BALL_R) { g.by = BALL_R; g.vy = Math.abs(g.vy); }
    else if (g.by > H - BALL_R) { g.by = H - BALL_R; g.vy = -Math.abs(g.vy); }

    if (g.vx < 0 && g.bx - BALL_R <= LEFT_FACE && g.bx + BALL_R >= INSET) {
      const off = (g.by - g.p[0]) / HALF;
      if (off >= -1.1 && off <= 1.1) bounce(g, off, 1, LEFT_FACE + BALL_R);
    } else if (g.vx > 0 && g.bx + BALL_R >= RIGHT_FACE && g.bx - BALL_R <= W - INSET) {
      const off = (g.by - g.p[1]) / HALF;
      if (off >= -1.1 && off <= 1.1) bounce(g, off, -1, RIGHT_FACE - BALL_R);
    }

    let scorer = -1;
    if (g.bx < -BALL_R) scorer = 1;
    else if (g.bx > W + BALL_R) scorer = 0;
    if (scorer >= 0) {
      if (++g.s[scorer] >= WIN_SCORE) {
        g.status = OVER; g.winner = scorer; g.vx = g.vy = 0;
      } else {
        serve(g, scorer === 0 ? -1 : 1);
      }
    }
  }

  function bounce(g, off, dirX, x) {
    let sp = Math.hypot(g.vx, g.vy) * GROWTH;
    if (sp > BALL_MAX) sp = BALL_MAX;
    const ang = off * (Math.PI / 3);
    g.vx = Math.cos(ang) * sp * dirX;
    g.vy = Math.sin(ang) * sp;
    g.bx = x;
  }

  // ---------- Bot ----------
  const BOTS = {
    easy:   { speed: 230, react: 0.30, err: 55 },
    medium: { speed: 400, react: 0.15, err: 26 },
    hard:   { speed: 580, react: 0.07, err: 12 },
  };

  function createBot(level) {
    return { c: BOTS[level] || BOTS.medium, timer: 0, aim: H / 2, y: H / 2, off: 0, wasToward: false };
  }

  // Where will the ball be when it reaches faceX, including wall bounces?
  function predict(g, faceX) {
    if (g.vx === 0) return g.by;
    const t = (faceX - g.bx) / g.vx;
    if (t < 0) return g.by;
    const r = H - 2 * BALL_R;
    let y = (g.by + g.vy * t - BALL_R) % (2 * r);
    if (y < 0) y += 2 * r;
    if (y > r) y = 2 * r - y;
    return y + BALL_R;
  }

  // Call once per tick before step(). Writes the bot's paddle target.
  function botUpdate(bot, g, side, dt) {
    const toward = g.status === PLAY && (side === 1 ? g.vx > 0 : g.vx < 0);
    if (toward && !bot.wasToward) bot.off = (Math.random() * 2 - 1) * bot.c.err; // one "mistake" per incoming ball
    bot.wasToward = toward;

    bot.timer -= dt;
    if (bot.timer <= 0) {
      bot.timer = bot.c.react;
      bot.aim = toward
        ? predict(g, side === 1 ? RIGHT_FACE - BALL_R : LEFT_FACE + BALL_R) + bot.off
        : H / 2;
    }
    const d = bot.aim - bot.y, m = bot.c.speed * dt;
    bot.y += d > m ? m : d < -m ? -m : d;
    g.t[side] = bot.y;
  }

  return {
    W, H, PADDLE_W, PADDLE_H, INSET, BALL_R, TICK,
    WAITING, COUNT, PLAY, OVER,
    create, start, step, createBot, botUpdate,
  };
});
