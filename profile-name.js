const API_BASE_URL = window.location.protocol === "file:" ? "http://127.0.0.1:4173" : "";
const nameInput = document.getElementById("profileName");
const status = document.getElementById("profileNameStatus");
let toastTimer = null;

function showProfileToast(message, isError = false) {
  const toast = document.getElementById("profileNameToast");
  toast.classList.toggle("is-error", isError);
  toast.querySelector("span:first-child").textContent = isError ? "✕" : "✓";
  document.getElementById("profileNameToastText").textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, 3500);
}

try { nameInput.value = JSON.parse(localStorage.getItem("currentUser") || "null")?.name || ""; } catch { /* Leave the field empty. */ }

async function loadMcpTokens() {
  const response = await fetch(`${API_BASE_URL}/api/mcp/tokens`, { cache: "no-store" });
  if (!response.ok) return;
  const tokens = await response.json();
  const list = document.getElementById("mcpTokenList");
  list.replaceChildren();
  if (!tokens.length) { list.textContent = "No MCP tokens created yet."; return; }
  tokens.forEach(token => {
    const row = document.createElement("div");
    const label = document.createElement("span");
    label.textContent = `${token.label} · created ${new Date(token.createdAt).toLocaleDateString()}${token.revokedAt ? " · revoked" : ""}`;
    row.append(label);
    if (!token.revokedAt) {
      const revoke = document.createElement("button");
      revoke.type = "button"; revoke.className = "button-secondary"; revoke.textContent = "Revoke";
      revoke.addEventListener("click", async () => {
        if (!confirm(`Revoke MCP token “${token.label}”?`)) return;
        const result = await fetch(`${API_BASE_URL}/api/mcp/tokens/${encodeURIComponent(token.id)}`, { method: "DELETE" });
        if (!result.ok) { status.textContent = "Could not revoke this MCP token."; return; }
        await loadMcpTokens();
      });
      row.append(" ", revoke);
    }
    list.append(row);
  });
}

document.getElementById("mcpTokenForm").addEventListener("submit", async event => {
  event.preventDefault();
  const label = document.getElementById("mcpTokenLabel").value.trim();
  const button = document.getElementById("createMcpTokenButton");
  if (!label) return;
  button.disabled = true;
  try {
    const response = await fetch(`${API_BASE_URL}/api/mcp/tokens`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "MCP token could not be created.");
    document.getElementById("mcpTokenReveal").value = result.token;
    document.getElementById("mcpTokenRevealField").hidden = false;
    document.getElementById("mcpTokenLabel").value = "";
    await loadMcpTokens();
  } catch (error) { status.textContent = error.message; }
  finally { button.disabled = false; }
});

document.getElementById("profileNameForm").addEventListener("submit", async event => {
  event.preventDefault();
  const name = nameInput.value.trim();
  if (!name) { status.textContent = "Enter your name."; return; }
  const button = document.getElementById("saveProfileButton");
  button.disabled = true; status.textContent = "Saving…";
  try {
    const response = await fetch(`${API_BASE_URL}/api/profile`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Your name could not be updated.");
    localStorage.setItem("currentUser", JSON.stringify(result.user));
    localStorage.setItem("authToken", result.token);
    // Refresh cached project history before the user returns to a project page.
    try { await hydrateWorkspaceFromDatabase(API_BASE_URL); } catch (error) { console.warn("Workspace refresh skipped.", error); }
    status.textContent = "Your name has been updated.";
    showProfileToast("Your name has been updated.");
    window.setTimeout(() => { window.location.href = "index.html"; }, 1400);
  } catch (error) { status.textContent = error.message; showProfileToast(error.message, true); }
  finally { button.disabled = false; }
});

loadMcpTokens();
