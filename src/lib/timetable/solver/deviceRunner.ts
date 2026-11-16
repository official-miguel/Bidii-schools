/**
 * src/lib/timetable/solver/deviceRunner.ts
 *
 * Browser-side glue for on-device timetable generation.
 *
 * A generating request used to be one POST: the server loaded the school's
 * data, called the remote solver, and saved the result. It is now three steps
 * behind the same call:
 *
 *   1. POST { ...body, phase: "prepare" }   server returns the solver input
 *   2. solve it here, in a Web Worker       no network, screen stays live
 *   3. POST { ...body, engineResult }       server re-checks every hard rule
 *                                           against its own data, then saves
 *
 * `postWithDeviceSolve` returns the final Response, shaped exactly like the
 * old single POST, so callers handle it the way they always did.
 *
 * If a Worker cannot be started, or it fails or overruns, step 3 is sent
 * without a result and the server runs the very same solver itself — the
 * page never solves on its main thread, so it never freezes.
 */

import type { CpSatInput } from "../cpSatEngine";
import { DEFAULT_TIME_LIMIT_MS, type LocalEngineResult } from "./localSolver";

let nextId = 1;

/** Solve in a background worker. Resolves null when that is not possible. */
export function solveOnDevice(
  input: CpSatInput,
  timeLimitMs: number = DEFAULT_TIME_LIMIT_MS
): Promise<LocalEngineResult | null> {
  return new Promise((resolve) => {
    if (typeof Worker === "undefined") { resolve(null); return; }

    let worker: Worker;
    try {
      worker = new Worker(new URL("./timetable.worker.ts", import.meta.url));
    } catch {
      resolve(null);
      return;
    }

    const id = nextId++;
    let settled = false;
    const finish = (result: LocalEngineResult | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      worker.terminate();
      resolve(result);
    };
    // The solver enforces its own limit; this only guards a wedged worker.
    const watchdog = setTimeout(() => finish(null), timeLimitMs + 5_000);

    worker.onmessage = (e: MessageEvent<{ id: number; result: LocalEngineResult | null }>) => {
      if (e.data?.id === id) finish(e.data.result ?? null);
    };
    worker.onerror = () => finish(null);
    worker.onmessageerror = () => finish(null);

    try {
      worker.postMessage({ id, input, timeLimitMs });
    } catch {
      finish(null);
    }
  });
}

const remembered = new Map<string, LocalEngineResult>();

type DeviceSolveOptions = {
  /** Keep the solved result under this key (e.g. a preview). */
  remember?: string;
  /** Send the result remembered under this key instead of solving again. */
  reuse?: string;
};

function post(url: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * POST `body` to a timetable-generating route, doing the solving on this
 * device. Drop-in for the fetch() call it replaces.
 */
export async function postWithDeviceSolve(
  url: string,
  body: Record<string, unknown>,
  options: DeviceSolveOptions = {}
): Promise<Response> {
  if (options.reuse) {
    const kept = remembered.get(options.reuse);
    remembered.delete(options.reuse);
    if (kept) return post(url, { ...body, engineResult: kept });
  }

  const prepared = await post(url, { ...body, phase: "prepare" });
  if (!prepared.ok) return prepared;

  let data: { phase?: string; engineInput?: CpSatInput } | null = null;
  try {
    data = await prepared.clone().json();
  } catch {
    data = null;
  }
  // Nothing for the device to solve — send the request the ordinary way.
  if (data?.phase === "skip") return post(url, body);
  // Not a prepare answer at all — it is already the final response.
  if (!data || data.phase !== "solve" || !data.engineInput) return prepared;

  const result = await solveOnDevice(data.engineInput);
  if (result && options.remember) remembered.set(options.remember, result);
  return post(url, result ? { ...body, engineResult: result } : body);
}
