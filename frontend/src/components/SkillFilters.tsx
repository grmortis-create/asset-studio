import { useState } from "react";
import { Search } from "lucide-react";
import type { Skill } from "../types";
import { cls } from "./ui";

export function useSkillFilters(skills: Skill[]) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All");
  const needle = query.trim().toLowerCase();
  const matches = skills.filter(s => [s.name, s.id, s.description, s.scope, s.category]
    .join(" ").toLowerCase().includes(needle));
  const active = matches.filter(s => s.enabled).length;
  const shown = matches.filter(s => filter === "All" || s.enabled === (filter === "Active"));
  const controls = (
    <div className="shrink-0 flex gap-2 flex-wrap p-2 border-b border-line items-center">
      <div className="flex items-center rounded-lg border border-line p-0.5 bg-bg">
        {["All", "Active", "Inactive"].map((label, i) => (
          <button key={label} type="button" onClick={() => setFilter(label)} aria-pressed={filter === label}
            className={cls("px-2 py-1 text-[11px] rounded-md", filter === label ? "text-brand bg-brand/15" : "text-muted hover:text-text")}>
            {label} <span className="tabular-nums opacity-75">{[matches.length, active, matches.length - active][i]}</span>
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
