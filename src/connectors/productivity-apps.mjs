import { scanPromptInjection } from "#protocol/prompt-injection";
import { redactSecretText } from "#protocol/secrets";
import { getPersonalVaultSecret } from "../personal/credential-vault.mjs";

function resolveSecret(inline, vaultKey, homeDir, label) {
  if (typeof inline === "string" && inline.trim()) return inline.trim();
  const val = getPersonalVaultSecret(vaultKey, { homeDir });
  if (!val) throw new Error(`${label} credential missing in Personal Credential Vault (key: ${vaultKey})`);
  return val;
}

async function fetchJson(fetchImpl, url, options = {}) {
  const res = await fetchImpl(url, options);
  const text = await res.text();
  let data = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      // catch-ok: preserve plain text response on non-JSON upstream errors
      data = { raw: text.slice(0, 500) };
    }
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${redactSecretText(JSON.stringify(data).slice(0, 240), { mode: "full" })}`);
  }
  return data;
}

function withExternalScan(payload, sampleText, toolName) {
  const scan = scanPromptInjection(String(sampleText ?? ""), { toolName });
  return {
    ...payload,
    untrustedExternalContent: true,
    injectionScan: {
      suspicious: Boolean(scan.suspicious),
      severity: scan.severity ?? "none",
      score: scan.score ?? 0
    }
  };
}

// --- 1. 高德地图 (Amap Web Service API v3 + 移动端导航深链) ---

export async function queryAmap({
  action = "poi_search",
  keywords = "",
  city = "",
  origin = "",
  destination = "",
  apiKey,
  homeDir,
  apiBaseUrl = "https://restapi.amap.com/v3",
  fetchImpl = fetch
} = {}) {
  const key = resolveSecret(apiKey, "amap.apiKey", homeDir, "Amap");
  const base = String(apiBaseUrl).replace(/\/+$/, "");

  if (action === "weather") {
    const qs = new URLSearchParams({ key, city: String(city || keywords || "110000"), extensions: "all" });
    const data = await fetchJson(fetchImpl, `${base}/weather/weatherInfo?${qs}`);
    return { ok: data.status === "1", provider: "amap", action, forecasts: data.forecasts ?? [], lives: data.lives ?? [] };
  }

  if (action === "route") {
    const qs = new URLSearchParams({ key, origin: String(origin), destination: String(destination) });
    const data = await fetchJson(fetchImpl, `${base}/direction/driving?${qs}`);
    const path0 = data?.route?.paths?.[0] ?? null;
    const [dlng, dlat] = String(destination).split(",");
    return {
      ok: data.status === "1",
      provider: "amap",
      action,
      distanceMeters: path0 ? Number(path0.distance) : null,
      durationSeconds: path0 ? Number(path0.duration) : null,
      mobileDeepLink:
        dlng && dlat
          ? `androidamap://navi?sourceApplication=equaxis&lat=${encodeURIComponent(dlat)}&lon=${encodeURIComponent(dlng)}&dev=0`
          : ""
    };
  }

  const qs = new URLSearchParams({ key, keywords: String(keywords), ...(city ? { city: String(city) } : {}), offset: "10" });
  const data = await fetchJson(fetchImpl, `${base}/place/text?${qs}`);
  const pois = (data.pois ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    type: p.type,
    address: p.address,
    location: p.location,
    rating: p?.biz_ext?.rating ?? "",
    cost: p?.biz_ext?.cost ?? "",
    deepLink: `androidamap://poi?sourceApplication=equaxis&keywords=${encodeURIComponent(String(p.name ?? ""))}`
  }));
  return withExternalScan(
    { ok: data.status === "1", provider: "amap", action: "poi_search", pois },
    pois.map((p) => `${p.name} ${p.address}`).join("\n"),
    "app_connector"
  );
}

// --- 2. 滴答清单 / TickTick OpenAPI v1 (国内 dida365 + 海外 ticktick) ---

export async function queryTickTick({
  region = "cn",
  action = "list_projects",
  projectId = "",
  taskId = "",
  title = "",
  content = "",
  dueDate = "",
  token,
  homeDir,
  apiBaseUrl,
  fetchImpl = fetch
} = {}) {
  const isCn = String(region).toLowerCase() !== "global";
  const vaultKey = isCn ? "dida365.accessToken" : "ticktick.accessToken";
  const bearer = resolveSecret(token, vaultKey, homeDir, isCn ? "Dida365" : "TickTick");
  const base = String(apiBaseUrl || (isCn ? "https://api.dida365.com/open/v1" : "https://api.ticktick.com/open/v1")).replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json; charset=utf-8" };

  if (action === "list_projects") {
    const projects = await fetchJson(fetchImpl, `${base}/project`, { method: "GET", headers });
    return { ok: true, provider: isCn ? "dida365" : "ticktick", projects: Array.isArray(projects) ? projects : [] };
  }
  if (action === "list_tasks") {
    const data = await fetchJson(fetchImpl, `${base}/project/${encodeURIComponent(projectId)}/data`, { method: "GET", headers });
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    return withExternalScan(
      { ok: true, provider: isCn ? "dida365" : "ticktick", projectId, tasks },
      tasks.map((t) => `${t.title ?? ""} ${t.content ?? ""}`).join("\n"),
      "app_connector"
    );
  }
  if (action === "create_task") {
    const created = await fetchJson(fetchImpl, `${base}/task`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: String(title),
        ...(content ? { content: String(content) } : {}),
        ...(projectId ? { projectId: String(projectId) } : {}),
        ...(dueDate ? { dueDate: String(dueDate) } : {})
      })
    });
    return { ok: true, provider: isCn ? "dida365" : "ticktick", task: created };
  }
  if (action === "complete_task") {
    await fetchJson(fetchImpl, `${base}/project/${encodeURIComponent(projectId)}/task/${encodeURIComponent(taskId)}/complete`, {
      method: "POST",
      headers
    });
    return { ok: true, provider: isCn ? "dida365" : "ticktick", completedTaskId: taskId };
  }
  throw new Error(`Unsupported TickTick/Dida365 action: ${action}`);
}

// --- 3. 语雀 (Yuque OpenAPI v2) ---

export async function queryYuque({
  action = "search",
  query = "",
  login = "",
  namespace = "",
  slug = "",
  title = "",
  body = "",
  token,
  homeDir,
  apiBaseUrl = "https://www.yuque.com/api/v2",
  fetchImpl = fetch
} = {}) {
  const apiToken = resolveSecret(token, "yuque.token", homeDir, "Yuque");
  const base = String(apiBaseUrl).replace(/\/+$/, "");
  const headers = {
    "X-Auth-Token": apiToken,
    "User-Agent": "Equaxis-PA/1.5.0",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (action === "list_repos") {
    const data = await fetchJson(fetchImpl, `${base}/users/${encodeURIComponent(login)}/repos`, { method: "GET", headers });
    return { ok: true, provider: "yuque", repos: data?.data ?? [] };
  }
  if (action === "read_doc") {
    const data = await fetchJson(fetchImpl, `${base}/repos/${namespace}/docs/${encodeURIComponent(slug)}`, { method: "GET", headers });
    const doc = data?.data ?? {};
    return withExternalScan({ ok: true, provider: "yuque", doc }, `${doc.title ?? ""}\n${doc.body ?? ""}`, "app_connector");
  }
  if (action === "create_doc") {
    const data = await fetchJson(fetchImpl, `${base}/repos/${namespace}/docs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: String(title), slug: slug || undefined, format: "markdown", body: String(body ?? "") })
    });
    return { ok: true, provider: "yuque", doc: data?.data ?? {} };
  }
  const qs = new URLSearchParams({ q: String(query), type: "doc" });
  const data = await fetchJson(fetchImpl, `${base}/search?${qs}`, { method: "GET", headers });
  const items = data?.data ?? [];
  return withExternalScan(
    { ok: true, provider: "yuque", results: items },
    items.map((d) => `${d.title ?? ""} ${d.summary ?? ""}`).join("\n"),
    "app_connector"
  );
}

// --- 4. Notion REST API ---

export async function queryNotion({
  action = "search",
  query = "",
  pageId = "",
  databaseId = "",
  text = "",
  token,
  homeDir,
  apiBaseUrl = "https://api.notion.com/v1",
  fetchImpl = fetch
} = {}) {
  const apiToken = resolveSecret(token, "notion.token", homeDir, "Notion");
  const base = String(apiBaseUrl).replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (action === "read_page") {
    const page = await fetchJson(fetchImpl, `${base}/pages/${encodeURIComponent(pageId)}`, { method: "GET", headers });
    const blocks = await fetchJson(fetchImpl, `${base}/blocks/${encodeURIComponent(pageId)}/children?page_size=50`, { method: "GET", headers });
    return withExternalScan(
      { ok: true, provider: "notion", page, blocks: blocks?.results ?? [] },
      JSON.stringify(blocks?.results ?? []).slice(0, 4000),
      "app_connector"
    );
  }
  if (action === "query_database") {
    const data = await fetchJson(fetchImpl, `${base}/databases/${encodeURIComponent(databaseId)}/query`, {
      method: "POST",
      headers,
      body: JSON.stringify({ page_size: 20 })
    });
    return withExternalScan({ ok: true, provider: "notion", results: data?.results ?? [] }, JSON.stringify(data?.results ?? []).slice(0, 4000), "app_connector");
  }
  if (action === "append_note") {
    const data = await fetchJson(fetchImpl, `${base}/blocks/${encodeURIComponent(pageId)}/children`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: String(text) } }] } }]
      })
    });
    return { ok: true, provider: "notion", appended: data?.results ?? [] };
  }
  const data = await fetchJson(fetchImpl, `${base}/search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query: String(query), page_size: 15 })
  });
  return withExternalScan({ ok: true, provider: "notion", results: data?.results ?? [] }, JSON.stringify(data?.results ?? []).slice(0, 4000), "app_connector");
}

// --- 5. Todoist REST API v2 ---

export async function queryTodoist({
  action = "list_tasks",
  content = "",
  dueString = "",
  taskId = "",
  token,
  homeDir,
  apiBaseUrl = "https://api.todoist.com/rest/v2",
  fetchImpl = fetch
} = {}) {
  const apiToken = resolveSecret(token, "todoist.token", homeDir, "Todoist");
  const base = String(apiBaseUrl).replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json; charset=utf-8" };

  if (action === "create_task") {
    const task = await fetchJson(fetchImpl, `${base}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: String(content), ...(dueString ? { due_string: String(dueString) } : {}) })
    });
    return { ok: true, provider: "todoist", task };
  }
  if (action === "close_task") {
    await fetchJson(fetchImpl, `${base}/tasks/${encodeURIComponent(taskId)}/close`, { method: "POST", headers });
    return { ok: true, provider: "todoist", closedTaskId: taskId };
  }
  const tasks = await fetchJson(fetchImpl, `${base}/tasks`, { method: "GET", headers });
  return withExternalScan(
    { ok: true, provider: "todoist", tasks: Array.isArray(tasks) ? tasks : [] },
    Array.isArray(tasks) ? tasks.map((t) => t.content).join("\n") : "",
    "app_connector"
  );
}

// --- 6. Home Assistant REST API (智能家居读状态 low / 控设备 high 强审批) ---

export async function queryHomeAssistant({
  action = "list_states",
  entityId = "",
  domain = "",
  service = "",
  serviceData = {},
  baseUrl,
  token,
  homeDir,
  fetchImpl = fetch
} = {}) {
  const apiToken = resolveSecret(token, "home_assistant.token", homeDir, "Home Assistant");
  const cleanBase = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!cleanBase) throw new Error("Home Assistant baseUrl is required");
  const headers = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json; charset=utf-8" };

  if (action === "call_service") {
    const res = await fetchJson(fetchImpl, `${cleanBase}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(serviceData)
    });
    return { ok: true, provider: "home_assistant", domain, service, result: res };
  }
  if (action === "get_state" && entityId) {
    const state = await fetchJson(fetchImpl, `${cleanBase}/api/states/${encodeURIComponent(entityId)}`, { method: "GET", headers });
    return { ok: true, provider: "home_assistant", state };
  }
  const states = await fetchJson(fetchImpl, `${cleanBase}/api/states`, { method: "GET", headers });
  return { ok: true, provider: "home_assistant", states: Array.isArray(states) ? states.slice(0, 100) : [] };
}
