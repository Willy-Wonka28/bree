/** Runs a task with its own deadline so one slow source never holds up a scan. */
export async function withTimeout<T>(label: string, ms: number, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([task(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson<T>(url: string, signal: AbortSignal, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(url, { signal, cache: "no-store", headers: { accept: "application/json", ...headers } });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  return (await res.json()) as T;
}
