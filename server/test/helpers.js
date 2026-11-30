'use strict';

// Deterministic RNG so failures can be reproduced.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Virtual clock: timers only fire when the test advances time.
function makeClock() {
  let now = 0;
  let queue = [];
  let nextId = 0;
  return {
    now: () => now,
    scheduler(fn, ms) {
      const item = { at: now + ms, fn, id: nextId++, cancelled: false };
      queue.push(item);
      return () => {
        item.cancelled = true;
      };
    },
    step() {
      queue = queue.filter((i) => !i.cancelled);
      if (!queue.length) return false;
      queue.sort((a, b) => a.at - b.at || a.id - b.id);
      const it = queue.shift();
      now = it.at;
      it.fn();
      return true;
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        queue = queue.filter((i) => !i.cancelled);
        queue.sort((a, b) => a.at - b.at || a.id - b.id);
        if (!queue.length || queue[0].at > target) break;
        this.step();
      }
      now = target;
    },
    pending() {
      return queue.filter((i) => !i.cancelled).length;
    },
  };
}

const c = (rank, suit, d = 0) => ({ id: `${d}-${rank}${suit}`, rank, suit });

module.exports = { mulberry32, makeClock, c };
