// Read-only client for Garmin's own Personal API. The key belongs to one account and never leaves the token call.

const ROOT = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const MARGIN_MS = 5 * 60_000;
const NEW_KEY = "Create a key at https://connect.garmin.com/app/settings/personalApiToken and store it as the secret GARMIN_PERSONAL_API_KEY.";

/** When a token expires, in ms. Unreadable tokens count as expired, so they are used once and not kept. */
function expiryOf(token: string) {
  try {
    const exp = Number(JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp);
    return isFinite(exp) ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export class GarminPersonal {
  private token = "";
  private expires = 0;
  private key: string;
  private send: typeof fetch;

  constructor(key: string | undefined, send: typeof fetch = (...a) => fetch(...a)) {
    this.key = key?.trim() ?? "";
    this.send = send;
  }

  private async getToken() {
    if (!this.key) throw new Error(`No Garmin Personal API key is set. ${NEW_KEY}`);
    if (this.token && this.expires - MARGIN_MS > Date.now()) return this.token;
    const res = await this.send(`${ROOT}${TOKEN_PATH}`, { method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${this.key}` } });
    if (res.status === 401 || res.status === 403) throw new Error(`Garmin refused the Personal API key (${res.status}); it may have expired. ${NEW_KEY}`);
    if (!res.ok) throw new Error(`Garmin token service ${res.status}`);
    // The answer is the token itself as plain text, not JSON.
    this.token = (await res.text()).trim();
    this.expires = expiryOf(this.token);
    return this.token;
  }

  private async get(path: string, params: Record<string, string>) {
    const call = async () =>
      this.send(`${ROOT}${path}?${new URLSearchParams(params)}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${await this.getToken()}` },
      });
    let res = await call();
    if (res.status === 401) {
      this.token = "";
      res = await call();
    }
    if (res.status === 429) throw new Error("Garmin's request limit is reached (429); try again later.");
    if (!res.ok) throw new Error(`Garmin Personal API ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  /** One row per day, oldest and newest included, YYYY-MM-DD. */
  async dailySummaries(startDate: string, endDate: string): Promise<any[]> {
    const body = await this.get("/usersummary-service/v2/dailysummaries", { startDate, endDate });
    if (body == null) return [];
    if (!Array.isArray(body.data)) throw new Error("Garmin sent daily summaries in an unknown format.");
    return body.data;
  }
}
