'use strict';
const { stats, fmtStats } = require('./util');

// Collects the outcome of one scenario: checks (assertions that do not stop the scenario), metrics, notes.
class T {
  constructor(name) {
    this.name = name;
    this.checks = [];
    this.metrics = {};
    this.notes = [];
    this.warns = [];
  }
  ok(cond, msg, detail) {
    this.checks.push({ ok: Boolean(cond), msg, detail: cond ? undefined : detail });
    return Boolean(cond);
  }
  eq(actual, expected, msg) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    return this.ok(ok, msg, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  metric(k, v) {
    this.metrics[k] = v;
  }
  lat(k, arr) {
    const s = stats(arr);
    this.metrics[k] = s;
    return s;
  }
  note(s) {
    this.notes.push(s);
  }
  warn(s) {
    this.warns.push(s);
  }
  get failures() {
    return this.checks.filter((c) => !c.ok);
  }
  headline() {
    return Object.entries(this.metrics)
      .map(([k, v]) => `${k}: ${v && typeof v === 'object' && 'p50' in v ? fmtStats(v) : typeof v === 'number' ? Math.round(v * 10) / 10 : v}`)
      .join(' | ');
  }
}

module.exports = { T };
