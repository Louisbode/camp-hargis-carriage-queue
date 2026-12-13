export interface LiveStatus {
  mode: "connecting" | "live" | "polling" | "offline";
  updatedAt: number | null;
}

export function connectionLabel(status: LiveStatus, now = Date.now()): string {
  if (status.updatedAt === null) {
    if (status.mode === "offline") return "No connection · retrying";
    if (status.mode === "polling") return "Reconnecting…";
    return "Connecting…";
  }
  const age = Math.max(0, Math.round((now - status.updatedAt) / 1000));
  const when = age < 2 ? "just now" : `${age}s ago`;
  if (status.mode === "live") return `Live · updated ${when}`;
  if (status.mode === "polling") return `Reconnecting · last updated ${when}`;
  return `No connection · last updated ${when}`;
}

export function watchLive(options: {
  eventsUrl: () => string;
  poll: () => Promise<unknown>;
  onData: (data: unknown) => void;
  onStatus: (status: LiveStatus) => void;
}): { stop(): void } {
  let stopped = false;
  let source: EventSource | null = null;
  let pollTimer: number | null = null;
  let reconnectTimer: number | null = null;
  let updatedAt: number | null = null;
  let mode: LiveStatus["mode"] = "connecting";

  const report = () => options.onStatus({ mode, updatedAt });

  const apply = (data: unknown) => {
    updatedAt = Date.now();
    options.onData(data);
    report();
  };

  const pollOnce = async () => {
    try {
      const data = await options.poll();
      if (stopped) return;
      if (!source) mode = "polling";
      apply(data);
    } catch {
      if (stopped) return;
      mode = "offline";
      report();
    }
  };

  const startPolling = () => {
    if (pollTimer !== null) return;
    mode = "polling";
    report();
    void pollOnce();
    pollTimer = window.setInterval(() => void pollOnce(), 4000);
  };

  const stopPolling = () => {
    if (pollTimer === null) return;
    window.clearInterval(pollTimer);
    pollTimer = null;
  };

  const connect = () => {
    if (stopped) return;
    source?.close();
    mode = updatedAt === null ? "connecting" : "polling";
    report();
    const stream = new EventSource(options.eventsUrl());
    source = stream;
    stream.onmessage = (event) => {
      if (stopped) return;
      stopPolling();
      mode = "live";
      try {
        apply(JSON.parse(String(event.data)));
      } catch {
        mode = "polling";
        startPolling();
      }
    };
    stream.onerror = () => {
      if (stopped) return;
      stream.close();
      if (source === stream) source = null;
      startPolling();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      reconnectTimer = window.setTimeout(connect, 8000);
    };
  };

  connect();
  const ageTimer = window.setInterval(report, 1000);

  return {
    stop() {
      stopped = true;
      source?.close();
      source = null;
      stopPolling();
      window.clearInterval(ageTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    },
  };
}
