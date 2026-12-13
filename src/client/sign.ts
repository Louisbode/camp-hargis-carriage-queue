import { byId } from "./dom.js";

const input = byId<HTMLInputElement>("sign-url");
const image = byId<HTMLImageElement>("qr");
const printed = byId<HTMLParagraphElement>("printed-url");
const error = byId<HTMLParagraphElement>("sign-error");

function usable(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function refresh(): void {
  const url = input.value.trim();
  printed.textContent = url;
  if (!usable(url)) {
    error.hidden = false;
    error.textContent = "Use a full link that starts with http:// or https://.";
    return;
  }
  error.hidden = true;
  image.src = `/api/qr.svg?url=${encodeURIComponent(url)}`;
}

let timer = 0;
input.addEventListener("input", () => {
  window.clearTimeout(timer);
  timer = window.setTimeout(refresh, 200);
});
byId<HTMLButtonElement>("print-sign").addEventListener("click", () => window.print());
input.value = `${location.origin}/`;
refresh();
