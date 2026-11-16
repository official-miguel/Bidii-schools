/**
 * src/lib/timetable/solver/timetable.worker.ts
 *
 * Web Worker entry: runs the timetable generator off the main thread so the
 * screen stays responsive while it works. No network access is used — the
 * whole problem arrives in the message and the whole answer goes back in one.
 */

import { solveTimetableLocally, type LocalEngineResult } from "./localSolver";
import type { CpSatInput } from "../cpSatEngine";

type Request = { id: number; input: CpSatInput; timeLimitMs?: number };
type Reply = { id: number; result: LocalEngineResult | null; error?: string };

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<Request>) => void) | null;
  postMessage: (msg: Reply) => void;
};

ctx.onmessage = (e) => {
  const { id, input, timeLimitMs } = e.data;
  try {
    // solveTimetableLocally never throws, but a worker must always answer.
    ctx.postMessage({ id, result: solveTimetableLocally(input, { timeLimitMs }) });
  } catch (err) {
    ctx.postMessage({ id, result: null, error: err instanceof Error ? err.message : String(err) });
  }
};
