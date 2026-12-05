// The Set Admin PIN window. Plain script: it talks only to window.pinDialog,
// which pinPreload.ts exposes, and the main process does the hashing.
(function () {
  const $ = (id) => document.getElementById(id);
  const say = (text, bad) => {
    $("message").textContent = text;
    $("message").className = bad ? "bad" : "good";
  };

  window.pinDialog.info().then((info) => {
    if (!info.isSet) $("current-row").hidden = true;
    (info.isSet ? $("current") : $("next")).focus();
  });

  $("cancel").addEventListener("click", () => window.close());
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") window.close(); });

  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const next = $("next").value.trim();
    if (next.length < 4) return say("An admin PIN needs at least 4 characters.", true);
    if (next !== $("again").value.trim()) return say("The two new PINs do not match.", true);
    $("save").disabled = true;
    say("Saving…", false);
    const r = await window.pinDialog.change($("current").value, next);
    $("save").disabled = false;
    if (r.ok) say("Admin PIN saved.", false);
    else say(r.message || "Not saved.", true);
  });
})();
