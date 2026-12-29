// What the Windows notification says when a project finishes, and where a click on it goes.
// Pure, so tests/turnendnotice.test.ts can hold it.
import { agentName } from "./agentRuns";

export interface NoticeRoot { id: string; name: string; path: string }

/** `c--Users-me-Desktop-brainrot-3d-game-research` -> `brainrot 3d game research`. */
export function fallbackName(projectId: string): string {
  const withoutDrive = projectId.replace(/^[a-z]--/i, "");
  return withoutDrive.split("-").filter(Boolean).slice(-6).join(" ") || projectId;
}

/** Ids are compared without case: one list writes the drive as `C--`, another as `c--`, and with an
 *  exact match most projects fell through to the guessed name. */
export function turnEndNotice(projectId: string, agent: string, roots: NoticeRoot[]) {
  const id = projectId.toLowerCase();
  const root = roots.find((r) => r.id.toLowerCase() === id);
  return {
    title: `${root?.name || fallbackName(projectId)} finished`,
    body: `${agentName(agent)} is done.` + (root?.path ? " Click to open this project." : ""),
    path: root?.path || "",
  };
}
