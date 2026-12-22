import { createContext } from "react";

/** The full-height column at the left of the window (App owns it, the Workspace fills it). */
export const LeftSide = createContext<HTMLElement | null>(null);
