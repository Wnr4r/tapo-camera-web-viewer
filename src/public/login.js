const form = document.querySelector("#login-form");
const errorText = document.querySelector("#login-error");
const submit = document.querySelector("#login-submit");

try {
  if (window.localStorage.getItem("tapo-viewer:theme") === "light") {
    document.documentElement.dataset.theme = "light";
  }
} catch {
  // Storage can be unavailable in private modes.
}

function showError(message) {
  errorText.textContent = message;
  errorText.hidden = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorText.hidden = true;
  submit.disabled = true;

  try {
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form)))
    });

    if (response.ok) {
      window.location.replace("/");
      return;
    }

    const payload = await response.json().catch(() => ({}));
    showError(payload.error || `Login failed (${response.status})`);
  } catch {
    showError("Cannot reach Tapo Viewer. Check your connection and try again.");
  }

  submit.disabled = false;
});
