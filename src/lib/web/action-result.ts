export type ActionResult<T = undefined> =
  | { status: "idle" }
  | { status: "ok"; message?: string; data?: T }
  | { status: "error"; message: string; needsStepUp?: boolean };

export const IDLE: ActionResult<never> = { status: "idle" };
