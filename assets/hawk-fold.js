/* ===========================================================================
   Folding sections.

   Any <details class="fold" data-fold="key"> remembers whether you left it
   open, under "hawk.fold.<key>" — the same key the old builder uses, so a
   section you opened there is open here too.

   Default is shut, unless the section carries data-open-default. A match
   page has eight sections and most visits want two of them; opening all of
   them is how the page got long enough to need this in the first place. The
   lineups are the exception — they are the thing you check first.
   =========================================================================== */
(() => {
  "use strict";

  const KEY = (k) => `hawk.fold.${k}`;

  /* ONE-TIME: let a NEW default actually reach someone who already has a
     stored choice. The lineups were shut by default until today, so anyone
     who collapsed them — or simply visited while that was the default and
     toggled something — carries a stored false that would outlive the change
     and make "open by default" do nothing on the only machine that matters.
     Cleared once; from here their own choice is remembered again as normal. */
  /* COMPARED AS A NUMBER, not against a list of version strings.

     Each block used to name the versions at which it was already done --
     `v !== "2" && v !== "3"` -- so every bump had to be added to every earlier
     block. v4 was not added to the first one. With everybody now on "4",
     `"4" !== "2" && "4" !== "3"` is true, so that block ran on EVERY page load
     and deleted hawk.fold.lineups and hawk.fold.ipLineups each time.

     What that cost: the Lineups fold on the match page and the in-play Lineups
     fold on the live page are the two sections carrying those keys. Collapse
     either one and the choice is written; on the next load it is deleted and
     `read(k, hasAttribute("data-open-default"))` falls back to open. They were
     the only two folds in the app that could never remember being closed, and
     the block's own comment says "from here their own choice is remembered
     again as normal". Found 2026-12-02 by audit.

     A threshold cannot develop this fault: a new block is `at < 5` and no
     existing one has to be edited. */
  try {
    const V = 4;
    const at = +(localStorage.getItem("hawk.fold.v") || 0) || 0;
    if (at < 2) {
      localStorage.removeItem("hawk.fold.lineups");
      localStorage.removeItem("hawk.fold.ipLineups");
    }
    /* v3: the Vault's five analysis sections moved INSIDE one "Analysis"
       fold. Their stored state is from when each was a band across the page
       and most of them were left open — which would make opening Analysis
       unfold four thousand pixels at once, the exact thing it exists to
       stop. Cleared once; from here each remembers your choice again. */
    if (at < 3) {
      for (const k of ["vWeek", "vWeeks", "vChart", "vLeagues", "vScore"])
        localStorage.removeItem(`hawk.fold.${k}`);
    }
    /* v4: Analysis and Bankroll now default OPEN. Every fold on the Vault
       defaulted shut, so the page opened on a column of closed headings and
       the v1 features inside them — the weekly report, the profit curve, the
       league table, the bankroll itself — read as never rebuilt. A stored
       false from before today would outlive the new default and the change
       would do nothing on the one machine that matters. */
    if (at < 4) {
      for (const k of ["vAnalysis", "vBank", "vWeek", "vLeagues"])
        localStorage.removeItem(`hawk.fold.${k}`);
    }
    if (at < V) localStorage.setItem("hawk.fold.v", String(V));
  } catch { /* private window: the defaults below apply anyway */ }
  const read = (k, dflt) => {
    try {
      const v = localStorage.getItem(KEY(k));
      return v == null ? dflt : JSON.parse(v);
    } catch { return dflt; }
  };
  const write = (k, v) => { try { localStorage.setItem(KEY(k), JSON.stringify(v)); } catch { /* private window */ } };

  function restore(root = document) {
    for (const d of root.querySelectorAll("details.fold[data-fold]")) {
      if (d.dataset.foldReady) continue;
      d.dataset.foldReady = "1";
      d.open = read(d.dataset.fold, d.hasAttribute("data-open-default"));
      d.addEventListener("toggle", () => write(d.dataset.fold, d.open));
    }
  }

  restore();
  // sections are revealed as their data arrives, so pick up new ones too
  if (window.MutationObserver) {
    new MutationObserver(() => restore()).observe(document.documentElement,
      { childList: true, subtree: true });
  }

  window.HAWKFold = { restore, read, write };
})();
