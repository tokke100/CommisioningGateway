/**
 * Theme choice system / light / dark (same pattern as the other tools), key 'commissioninggateway.theme'.
 * Loaded in <head> so the choice is applied before the first paint.
 */
(function () {
  'use strict';
  const KEY = 'commissioninggateway.theme';
  const THEMES = ['system', 'light', 'dark'];

  function load() {
    try { const v = localStorage.getItem(KEY); return THEMES.includes(v) ? v : 'system'; } catch (e) { return 'system'; }
  }
  function save(v) { try { localStorage.setItem(KEY, v); } catch (e) { /* no storage */ } }
  function apply(v) {
    if (v === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', v);
  }
  apply(load());

  document.addEventListener('DOMContentLoaded', () => {
    const cur = load();
    document.querySelectorAll('input[name="theme"]').forEach((inp) => {
      inp.checked = inp.value === cur;
      inp.addEventListener('change', () => { apply(inp.value); save(inp.value); });
    });
  });
})();
