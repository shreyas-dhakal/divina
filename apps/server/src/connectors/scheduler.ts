import { runSync, type SyncServices } from "./sync.js";

export interface SyncSchedule {
  intervalMinutes: number;
  concurrency: number;
}

function positiveInt(raw: string | undefined, max: number): number | undefined {
  if (raw && /^[0-9]+$/.test(raw) && Number(raw) > 0 && Number(raw) <= max) return Number(raw);
}

export function connectorSyncSchedule(env: NodeJS.ProcessEnv = process.env): SyncSchedule | undefined {
  const intervalMinutes = positiveInt(env.DIVINA_CONNECTOR_SYNC_INTERVAL_MINUTES, 2_147_483_647);
  if (!intervalMinutes) return;
  return { intervalMinutes, concurrency: positiveInt(env.DIVINA_CONNECTOR_SYNC_CONCURRENCY, 2_147_483_647) ?? 2 };
}

export async function syncDueConnectors(
  services: SyncServices, schedule: SyncSchedule, signal: AbortSignal, warn: () => void,
): Promise<void> {
  if (signal.aborted) return;
  const { rows } = await services.pool.query<{ id: string; org_id: string; project_id: string }>(
    "select * from public.due_connectors($1)", [schedule.intervalMinutes]);
  const due = rows.values();
  async function worker() {
    for (let item = due.next(); !item.done; item = due.next()) {
      if (signal.aborted) return;
      const row = item.value;
      try {
        await runSync({ ...services, org: row.org_id, project: row.project_id, signal,
          intervalMinutes: schedule.intervalMinutes }, row.id, "schedule");
      } catch {
        if (!signal.aborted) warn();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(rows.length, schedule.concurrency) }, worker));
}

export function startConnectorScheduler(services: SyncServices, schedule: SyncSchedule, warn: () => void) {
  const shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;

  function nextTick(at: number) {
    // Node timers clamp delays above 2^31-1ms. Long intervals can span multiple timers.
    timer = setTimeout(() => {
      if (Date.now() < at) nextTick(at);
      else tick();
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now()))).unref();
  }

  function tick() {
    const next = Date.now() + schedule.intervalMinutes * 60_000;
    pending = syncDueConnectors(services, schedule, shutdown.signal, warn)
      .catch(() => { if (!shutdown.signal.aborted) warn(); })
      .finally(() => { if (!shutdown.signal.aborted) nextTick(next); });
  }

  tick();
  return async () => {
    shutdown.abort();
    clearTimeout(timer);
    await pending;
  };
}
