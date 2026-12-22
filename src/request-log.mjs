// Bounded in-memory request log for the admin API.
const DEFAULT_MAX = 200;

export class RequestLog {
  constructor({ max = DEFAULT_MAX, now = Date.now } = {}) {
    this.max = Math.max(1, Number(max) || DEFAULT_MAX);
    this.now = now;
    this.entries = [];
    this.total = 0;
  }

  add(entry) {
    this.total++;
    const item = { at: new Date(this.now()).toISOString(), ...entry };
    this.entries.push(item);
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    return item;
  }

  list(limit = 50) {
    const n = Math.max(1, Math.min(this.max, Number(limit) || 50));
    return this.entries.slice(-n).reverse();
  }

  clear() {
    this.entries = [];
  }

  get size() { return this.entries.length; }
}
