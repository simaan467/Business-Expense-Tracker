/* Shared browser/Node helpers for consistent expense labels and search. */
(function exposeExpenseHelper(root, factory) {
  const helper = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = helper;
  root.ExpenseHelper = helper;
})(typeof globalThis !== "undefined" ? globalThis : this, function createExpenseHelper() {
  // The registry is intentionally a JSON file so names and their aliases can
  // be maintained without editing application logic. The server loads it at
  // startup; the browser loads the same file on the project page.
  let registry = { receivers: [] };
  if (typeof module !== "undefined" && module.exports) {
    try { registry = require("./receiver-names.json"); } catch (_) { /* browser supplies it */ }
  }

  function normalize(value) {
    return String(value || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  }
  function getAliases() {
    const aliases = {};
    (Array.isArray(registry.receivers) ? registry.receivers : []).forEach(entry => {
      const name = String(entry?.name || "").trim();
      if (!name) return;
      [name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].forEach(alias => {
        const key = normalize(alias);
        if (key) aliases[key] = name;
      });
    });
    return aliases;
  }
  function canonical(value) {
    const normalized = normalize(value);
    return normalize(getAliases()[normalized] || normalized);
  }
  function canonicalPaidTo(value) {
    const original = String(value || "").trim();
    const normalized = normalize(original);
    if (!original) return "";
    return getAliases()[normalized] || original;
  }
  function matchesKeyword(transaction, keyword) {
    const needle = canonical(keyword);
    if (!needle) return true;
    return [transaction?.receiver, transaction?.details]
      .some(value => canonical(value).includes(needle));
  }
  function uniquePaidToSuggestions(names) {
    const seen = new Set();
    return names.map(canonicalPaidTo).filter(name => {
      const key = canonical(name);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  function setRegistry(nextRegistry) {
    registry = nextRegistry && Array.isArray(nextRegistry.receivers) ? nextRegistry : { receivers: [] };
  }
  function getKnownPaidToNames() {
    return uniquePaidToSuggestions((registry.receivers || []).map(entry => entry.name));
  }
  return { normalize, canonical, canonicalPaidTo, matchesKeyword, uniquePaidToSuggestions, setRegistry, getKnownPaidToNames };
});
