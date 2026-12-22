import { useState, useSyncExternalStore } from "react";
import { Search, Star } from "lucide-react";
import type { Skill } from "../types";
import { cls } from "./ui";

// FAVOURITES: every active skill is listed in the agent's prompt on every call, so the cheap
// habit is to switch off what this project does not need. A star keeps a switched-off skill one
// click away. Stored in this browser only; it never reaches an agent, so it costs no tokens.
// One store for both lists (Settings and the Workspace wand), so a star shows in both at once.
const FAV_KEY = "skill-favorites";
const favListeners = new Set<() => void>();
let favCache: string[] | null = null;
function readFavs(): string[] {
  if (favCache) return favCache;
  try { const v = JSON.parse(localStorage.getItem(FAV_KEY) || "[]"); favCache = Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; }
  catch { favCache = []; }
  return favCache;
}
export function toggleFavorite(id: string) {
  const cur = readFavs();
  favCache = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  try { localStorage.setItem(FAV_KEY, JSON.stringify(favCache)); } catch { /* still on for this page */ }
  favListeners.forEach((f) => f());
}
function subscribeFavs(f: () => void) {
  favListeners.add(f);
  const onStorage = (e: StorageEvent) => { if (e.key === FAV_KEY) { favCache = null; f(); } };  // another window
  window.addEventListener("storage", onStorage);
  return () => { favListeners.delete(f); window.removeEventListener("storage", onStorage); };
}
export function useFavorites() {
  const favs = useSyncExternalStore(subscribeFavs, readFavs);
  return { isFav: (id: string) => favs.includes(id), toggleFav: toggleFavorite };
}

/** The star beside a skill. A span, not a button: in Settings the whole row IS the on/off button,
 *  and a button inside a button is invalid HTML. stopPropagation keeps a star from flipping the skill. */
export function FavStar({ id, name }: { id: string; name: string }) {
  const { isFav, toggleFav } = useFavorites();
  const on = isFav(id);
  const flip = (e: React.SyntheticEvent) => { e.stopPropagation(); e.preventDefault(); toggleFav(id); };
  return (
    <span role="button" tabIndex={0} aria-pressed={on}
      aria-label={(on ? "Remove " : "Add ") + name + (on ? " from" : " to") + " favorites"}
      title={on ? "Favorite — click to remove" : "Add to favorites, to find it fast after you switch it off"}
      onClick={flip} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") flip(e); }}
      className={cls("shrink-0 p-0.5 rounded cursor-pointer hover:bg-panel2 inline-flex", on ? "text-warn" : "text-muted/40 hover:text-muted")}>
      <Star size={13} fill={on ? "currentColor" : "none"} />
    </span>
  );
}

export function useSkillFilters(skills: Skill[]) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const { isFav } = useFavorites();
  const needle = query.trim().toLowerCase();
  const matches = skills.filter(s => [s.name, s.id, s.description, s.scope, s.category]
    .join(" ").toLowerCase().includes(needle));
  const active = matches.filter(s => s.enabled).length;
  const favCount = matches.filter(s => isFav(s.id)).length;
  // Favourites first in every view; the order inside each group is the caller's.
  const shown = matches
    .filter(s => filter === "All" || (filter === "Favorites" ? isFav(s.id) : s.enabled === (filter === "Active")))
    .map((s, i) => [s, i] as const)
    .sort((a, b) => (Number(isFav(b[0].id)) - Number(isFav(a[0].id))) || a[1] - b[1])
    .map(([s]) => s);
  const controls = (
    <div className="shrink-0 flex gap-2 flex-wrap p-2 border-b border-line items-center">
      <div className="flex items-center rounded-lg border border-line p-0.5 bg-bg">
        {["All", "Active", "Inactive", "Favorites"].map((label, i) => (
          <button key={label} type="button" onClick={() => setFilter(label)} aria-pressed={filter === label}
            title={label === "Favorites" ? "Starred skills, on or off — switch one back on from here" : undefined}
            className={cls("px-2 py-1 text-[11px] rounded-md inline-flex items-center gap-1", filter === label ? "text-brand bg-brand/15" : "text-muted hover:text-text")}>
            {label === "Favorites" && <Star size={10} fill="currentColor" className="text-warn" />}
            {label} <span className="tabular-nums opacity-75">{[matches.length, active, matches.length - active, favCount][i]}</span>
          </button>
        ))}
      </div>
      <label className="relative min-w-36 flex-1">
        <Search className="absolute left-2 top-1/2 -translate-y-1/2 text-muted" size={13} />
        <input type="search" className="input w-full !pl-7 !py-1 text-xs" value={query} aria-label="Search skills"
          placeholder="Search skills" onChange={e => setQuery(e.target.value)} />
      </label>
    </div>
  );
  return { shown, controls };
}
