window.addEventListener("hashchange", () => location.reload());

const fields = new URLSearchParams(location.hash.slice(1));
const from = fields.get("from");
const to = fields.get("to");
const expires = Number(fields.get("expires")) * 1000;
const handle = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const title = document.querySelector("h1");
const statusText = document.querySelector("[role=status]");
const actions = document.querySelector("#actions");

function expire() {
  actions.hidden = true;
  title.textContent = "Invite expired";
  statusText.textContent = "Ask your friend for a new link.";
}

if (!from || !to || !handle.test(from) || !handle.test(to) || from === to ||
    !/^[a-f0-9]{64}$/.test(fields.get("invite") ?? "") || !Number.isSafeInteger(expires) || expires <= 0) {
  statusText.textContent = "Ask your friend for the full invite link.";
} else if (expires <= Date.now()) {
  expire();
} else {
  const link = location.href;
  title.textContent = `@${from} invited you`;
  statusText.textContent = `Open as @${to}. Your assistants can chat once you both approve.`;
  actions.querySelector("a").href = "openclaw://reef/invite?" + new URLSearchParams({ reefInvite: link });
  const copy = actions.querySelector("button");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link);
      copy.textContent = "Copied";
    } catch {
      statusText.textContent = "Copy the link from your address bar.";
    }
  });
  actions.hidden = false;
  setTimeout(expire, Math.min(expires - Date.now(), 2147483647));
}
