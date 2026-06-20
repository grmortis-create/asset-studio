export const THEMES = [
  { id: "midnight", label: "Midnight" },
  { id: "black", label: "Black (darker)" },
  { id: "contrast", label: "High Contrast" },
  { id: "slate", label: "Slate" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

const KEY = "asset-studio-theme";

export function getStoredTheme(): ThemeId {
  const t = (typeof localStorage !== "undefined" && localStorage.getItem(KEY)) as ThemeId | null;
  return t && THEMES.some((x) => x.id === t) ? t : "midnight";
}

export function applyTheme(id: ThemeId) {
  document.documentElement.dataset.theme = id;
  try {
    localStorage.setItem(KEY, id);
  } catch {
    /* ignore */
  }
}

export function initTheme() {
  applyTheme(getStoredTheme());
}
