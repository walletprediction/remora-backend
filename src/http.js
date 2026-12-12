const UA = { "user-agent": "remora-engine/1.0", accept: "application/json" };

export async function getJSON(url, { timeoutMs = 12_000, retries = 1 } = {}) {
  let err;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(url.split("?")[0] + " -> HTTP " + r.status);
      return await r.json();
    } catch (e) { err = e; if (i < retries) await sleep(800 * (i + 1)); }
  }
  throw err;
}

export async function postJSON(url, body, { timeoutMs = 20_000, raw = false } = {}) {
  const r = await fetch(url, { method: "POST", headers: { ...UA, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(url + " -> HTTP " + r.status + " " + (await r.text()).slice(0, 200));
  return raw ? new Uint8Array(await r.arrayBuffer()) : r.json();
}

export const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
