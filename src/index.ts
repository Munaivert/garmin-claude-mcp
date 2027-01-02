import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { assessHeartRateSource, gunzipIfNeeded, readFitDevices, type FitDevice } from "./heartRateSource";
import { dailyCalories } from "./dailyCalories";
import { GarminPersonal } from "./garminPersonal";
import { addDays, checkLoad } from "./loadCheck";
import { analyzeRun } from "./runAnalysis";
import { mean, paceText, round } from "./stats";

const BASE = "https://intervals.icu/api/v1";

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private garmin = new GarminPersonal((this.env as any).GARMIN_PERSONAL_API_KEY);

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  private async icuFile(path: string) {
    const res = await fetch(`${BASE}${path}`, { headers: { Authorization: this.authHeader() } });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
    return gunzipIfNeeded(new Uint8Array(await res.arrayBuffer()));
  }

  /** An activity with its streams, plus the devices listed in the original file. */
  private async activityWithSource(activityId: string, types: string) {
    const id = encodeURIComponent(activityId);
    let devices: FitDevice[] | null = null;
    let fileError: string | null = null;
    const [activity, streams] = await Promise.all([
      this.icu(`/activity/${id}`),
      this.icu(`/activity/${id}/streams?types=${types}`),
      this.icuFile(`/activity/${id}/file`)
        .then((bytes) => {
          devices = readFitDevices(bytes);
        })
        .catch((e) => {
          fileError = e instanceof Error ? e.message : String(e);
        }),
    ]);
    const byType: Record<string, (number | null)[]> = {};
    for (const s of Array.isArray(streams) ? streams : []) {
      if (s && typeof s.type === "string" && Array.isArray(s.data)) byType[s.type] = s.data;
    }
    return { activity, byType, devices: devices as FitDevice[] | null, fileError: fileError as string | null };
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      { days: z.number().optional().describe("Days back, default 14") },
      async ({ days = 14 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getWellness",
      { days: z.number().optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getActivityIntervals",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i220933162"),
      },
      async ({ activityId }) => {
        const id = encodeURIComponent(activityId);
        const [activity, data] = await Promise.all([this.icu(`/activity/${id}`), this.icu(`/activity/${id}/intervals`)]);
        const isRun = /Run$/.test(String(activity?.type ?? ""));
        const intervals = Array.isArray(data?.icu_intervals) ? data.icu_intervals : [];
        const compact = intervals.map((iv: any, i: number) => ({
          n: i + 1,
          label: iv.label ?? null,
          type: iv.type ?? null,
          start_s: iv.start_time ?? null,
          end_s: iv.end_time ?? null,
          moving_s: iv.moving_time ?? null,
          distance_m: round(iv.distance, 0),
          pace_min_km: paceText(iv.average_speed),
          gap_min_km: paceText(iv.gap),
          hr_avg: round(iv.average_heartrate, 0),
          hr_max: round(iv.max_heartrate, 0),
          cadence_spm: iv.average_cadence == null ? null : round(isRun ? iv.average_cadence * 2 : iv.average_cadence, 0),
          stride_m: round(iv.average_stride, 2),
          elevation_gain_m: round(iv.total_elevation_gain, 0),
          decoupling_pct: round(iv.decoupling, 1),
        }));
        const result = {
          activity: {
            id: activity?.id ?? activityId,
            name: activity?.name ?? null,
            type: activity?.type ?? null,
            start: activity?.start_date_local ?? null,
            lap_count: activity?.icu_lap_count ?? null,
          },
          cadence_note: isRun ? "cadence_spm = steps per minute (both feet)" : "cadence as recorded",
          intervals: compact,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "getActivitySplits",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i220933162"),
        splitSeconds: z.number().optional().describe("Length of each split in seconds, default 300"),
        minSpeed: z
          .number()
          .optional()
          .describe("Only count samples faster than this speed in m/s, e.g. 1.9 to leave out walking. Default 0 (all samples)"),
      },
      async ({ activityId, splitSeconds = 300, minSpeed = 0 }) => {
        const id = encodeURIComponent(activityId);
        const types = "time,heartrate,cadence,distance,velocity_smooth,altitude";
        const [activity, streams] = await Promise.all([
          this.icu(`/activity/${id}`),
          this.icu(`/activity/${id}/streams?types=${types}`),
        ]);
        const isRun = /Run$/.test(String(activity?.type ?? ""));
        const byType: Record<string, number[]> = {};
        for (const s of Array.isArray(streams) ? streams : []) {
          if (s && typeof s.type === "string" && Array.isArray(s.data)) byType[s.type] = s.data;
        }
        const result = {
          activity: {
            id: activity?.id ?? activityId,
            name: activity?.name ?? null,
            type: activity?.type ?? null,
            start: activity?.start_date_local ?? null,
          },
          split_seconds: splitSeconds,
          min_speed_m_s: minSpeed,
          cadence_note: isRun ? "cadence_spm = steps per minute (both feet)" : "cadence as recorded",
          ...summarizeStreams(byType, Math.max(30, splitSeconds), minSpeed, isRun),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "getHeartRateSource",
      "Tells whether an external heart rate strap was connected during an activity and whether it kept working (yes, partly, no or unknown), with the reasons.",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i220933162"),
      },
      async ({ activityId }) => {
        const { activity, byType, devices, fileError } = await this.activityWithSource(activityId, "time,heartrate,respiration");
        const result = {
          activity: {
            id: activity?.id ?? activityId,
            name: activity?.name ?? null,
            type: activity?.type ?? null,
            start: activity?.start_date_local ?? null,
          },
          ...assessHeartRateSource({ devices, fileError, streams: byType }),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "analyzeRun",
      "Efficiency (EF), decoupling, pace and heart rate of the steady part of one run. Every outcome has a reliability (high, medium, low or none) with the reasons; always pass that on together with the number.",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i220933162"),
        steadyUntilSeconds: z
          .number()
          .optional()
          .describe("Ignore everything after this second. Default: up to the first clearly faster lap (strides, intervals), or the whole run"),
        minSpeed: z.number().optional().describe("Leave out samples slower than this speed in m/s (walking). Default 1.85"),
      },
      async ({ activityId, steadyUntilSeconds, minSpeed }) => {
        const [{ activity, byType, devices, fileError }, laps] = await Promise.all([
          this.activityWithSource(activityId, "time,heartrate,respiration,cadence,distance,velocity_smooth"),
          this.icu(`/activity/${encodeURIComponent(activityId)}/intervals`),
        ]);
        if (!/Run$/.test(String(activity?.type ?? ""))) throw new Error(`Activity ${activityId} is not a run`);
        const result = analyzeRun({
          activity,
          laps: Array.isArray(laps?.icu_intervals) ? laps.icu_intervals : [],
          streams: byType,
          source: assessHeartRateSource({ devices, fileError, streams: byType }),
          minSpeed,
          steadyUntil: steadyUntilSeconds,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "getLoadCheck",
      "Load per week, the longest run of the past 30 days with the 10% limit, planned runs against that limit, and resting HR, HRV and sleep against measured nights. Every outcome has a reliability (high, medium, low or none) with the reasons; always pass that on together with the number.",
      {
        today: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("The athlete's local date, YYYY-MM-DD. Default: today in UTC"),
      },
      async ({ today = new Date().toISOString().slice(0, 10) }) => {
        const oldest = addDays(today, -60);
        const [activities, wellness, events] = await Promise.all([
          this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`),
          this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`),
          this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${addDays(today, 7)}`),
        ]);
        const list = (v: unknown) => (Array.isArray(v) ? v : []);
        const result = checkLoad({ today, activities: list(activities), wellness: list(wellness), events: list(events) });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "getDailyCalories",
      "Calories burned per day as Garmin Connect shows them: total, resting and active, plus the average of the complete days. Every outcome has a reliability (high, medium, low or none) with the reasons; always pass that on together with the number.",
      {
        days: z.number().int().min(1).max(90).optional().describe("Number of days including today, default 7, at most 90"),
        today: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("The athlete's local date, YYYY-MM-DD. Default: today in UTC"),
      },
      async ({ days = 7, today = new Date().toISOString().slice(0, 10) }) => {
        const dates = Array.from({ length: days }, (_, i) => addDays(today, i - days + 1));
        const result = dailyCalories({ today, dates, summaries: await this.garmin.dailySummaries(dates[0], today) });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "getSportSettings",
      {
        sport: z.string().optional().describe("Only settings whose types include this sport, e.g. Run. Default: all"),
      },
      async ({ sport }) => {
        const data = await this.icu(`/athlete/${athlete}/sport-settings`);
        const list = Array.isArray(data) ? data : [];
        const picked = sport ? list.filter((s: any) => Array.isArray(s?.types) && s.types.includes(sport)) : list;
        return { content: [{ type: "text", text: JSON.stringify(picked) }] };
      },
    );

    this.server.tool(
      "updateSportSettings",
      {
        settingsId: z.string().describe("The id of the sport settings from getSportSettings (or a type such as Run)"),
        fields: z
          .record(z.string(), z.any())
          .describe("Fields to change, using the exact field names that getSportSettings returns, e.g. {\"lthr\": 168, \"max_hr\": 190}"),
        recalcHrZones: z.boolean().optional().describe("Recalculate the HR zones from the new threshold. Default false"),
      },
      async ({ settingsId, fields, recalcHrZones = false }) => {
        const id = encodeURIComponent(settingsId);
        const data = await this.icu(`/athlete/${athlete}/sport-settings/${id}?recalcHrZones=${recalcHrZones}`, {
          method: "PUT",
          body: JSON.stringify(fields),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );
  }
}

function summarizeStreams(byType: Record<string, number[]>, splitSeconds: number, minSpeed: number, isRun: boolean) {
  const time = byType.time ?? [];
  const hr = byType.heartrate ?? [];
  const cad = byType.cadence ?? [];
  const dist = byType.distance ?? [];
  const vel = byType.velocity_smooth ?? [];
  const alt = byType.altitude ?? [];
  const n = time.length;
  const cadFactor = isRun ? 2 : 1;

  type Bucket = { from: number; to: number; idx: number[] };
  const buckets: Bucket[] = [];
  for (let i = 0; i < n; i++) {
    const t = time[i];
    const k = Math.floor(t / splitSeconds);
    if (!buckets[k]) buckets[k] = { from: k * splitSeconds, to: (k + 1) * splitSeconds, idx: [] };
    buckets[k].idx.push(i);
  }

  const summarize = (idx: number[]) => {
    const kept = minSpeed > 0 ? idx.filter((i) => (vel[i] ?? 0) >= minSpeed) : idx;
    if (!kept.length) return null;
    // time and distance counted only over kept samples (sum of step deltas)
    let secs = 0;
    let meters = 0;
    for (const i of kept) {
      if (i === 0) continue;
      const dt = time[i] - time[i - 1];
      if (dt > 0 && dt <= 10) {
        secs += dt;
        if (dist.length) meters += Math.max(0, (dist[i] ?? 0) - (dist[i - 1] ?? 0));
      }
    }
    const speed = secs > 0 && meters > 0 ? meters / secs : mean(kept.map((i) => vel[i]));
    const hrAvg = mean(kept.map((i) => hr[i]).filter((v) => v > 0));
    const cadAvg = mean(kept.map((i) => cad[i]).filter((v) => v > 0));
    const altVals = kept.map((i) => alt[i]).filter((v) => v != null && isFinite(v));
    return {
      seconds: Math.round(secs),
      distance_m: Math.round(meters),
      pace_min_km: paceText(speed),
      hr_avg: round(hrAvg, 0),
      hr_max: hr.length ? round(Math.max(...kept.map((i) => hr[i] ?? 0)), 0) : null,
      cadence_spm: cadAvg == null ? null : round(cadAvg * cadFactor, 0),
      altitude_change_m: altVals.length ? round(altVals[altVals.length - 1] - altVals[0], 0) : null,
    };
  };

  const splits = buckets
    .filter(Boolean)
    .map((b) => ({ from_s: b.from, to_s: b.to, ...(summarize(b.idx) ?? { seconds: 0 }) }))
    .filter((s) => (s as any).seconds > 0);

  const all = summarize(Array.from({ length: n }, (_, i) => i));
  return {
    samples: n,
    streams_found: Object.keys(byType),
    total: all,
    splits,
  };
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
