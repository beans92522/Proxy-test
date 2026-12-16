const form = document.querySelector("#nav");
const input = document.querySelector("#address");
const result = document.querySelector("#result");
const frame = document.querySelector("#page");
const message = document.querySelector("#message");

function navigate(raw) {
  let url;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    message.textContent = "That address doesn't look valid.";
    return;
  }
  if (url.protocol !== "https:") {
    message.textContent = "Only HTTPS addresses are supported.";
    return;
  }
  input.value = url.href;
  frame.src = `/fetch?url=${encodeURIComponent(url.href)}`;
  result.hidden = false;
  document.querySelector("#page-title").textContent = url.hostname;
  message.textContent = "Loading through the approved-domain demo server…";
}
form.addEventListener("submit", e => {
  e.preventDefault();
  navigate(input.value.trim());
});
document.querySelectorAll(".shortcut").forEach(button => {
  button.addEventListener("click", () => navigate(button.dataset.url));
});
document.querySelector("#close").addEventListener("click", () => {
  frame.src = "about:blank";
  result.hidden = true;
});
frame.addEventListener("load", () => {
  if (!result.hidden) message.textContent = "Preview loaded. Some websites may refuse to display inside an embedded frame.";
});