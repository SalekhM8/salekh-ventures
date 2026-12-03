import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

/**
 * Load a leads file into a client's runner, through the import route, as that tenant's owner:
 *
 *   WH_API_TOKEN=... npm run import-leads -- --file leads.json --version leads_2026-12-03 --url http://127.0.0.1:8080 --member <the owner's member id there>
 *
 * The file is a JSON list of leads (or `{ "leads": [...] }`). It is sent 2,000 at a time under the one version
 * label, the version is then marked complete (so a lead the file no longer names drops off the list), and the
 * runner's counts are read back and compared with the file's own.
 *
 *   - the token is read from the environment (WH_API_TOKEN), never from the command line, and is never printed
 *   - IT REFUSES ANY ADDRESS THAT IS NOT THIS MACHINE unless --allow-remote is given, and then only over https
 *   - `--no-complete` loads without marking the version complete (nothing drops off the list)
 *   - nothing of any lead is printed: only counts
 */

export const CHUNK = 2000;
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface ImportLeadsOptions {
  file: string;
  version: string;
  /** The runner's own address, with no path: http://127.0.0.1:8080 */
  url: string;
  token: string;
  /** The member the calls are made as: the tenant's owner on that runner. */
  member: string;
  allowRemote?: boolean;
  complete?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export interface ImportLeadsResult {
  leads: number;
  calls: number;
  added: number;
  changed: number;
  unchanged: number;
  dropped: number | null;
  /** The runner's counts after the import, and whether each cell is what the file holds. */
  counts: { total: number; offList: number; cells: { market: string; sell: number; profit: number; n: number }[] };
  matches: boolean;
  differences: string[];
}

/** Where the runner is, checked: this machine, or (only when asked for) somewhere else over https. */
export function checkTarget(url: string, allowRemote: boolean): { ok: true; base: string } | { ok: false; reason: string } {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { ok: false, reason: "--url is not an address" }; }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname.replace(/\/+$/, "") !== "") return { ok: false, reason: "--url must be the runner's own address with nothing after it" };
  const local = LOCAL.has(parsed.hostname);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "--url must be an http or https address" };
  if (!local && !allowRemote) return { ok: false, reason: "that address is not this machine. Nothing was sent. To load leads into a runner elsewhere, say so with --allow-remote" };
  if (!local && parsed.protocol !== "https:") return { ok: false, reason: "a runner that is not on this machine is only ever reached over https" };
  return { ok: true, base: parsed.origin };
}

export async function importLeadsFile(options: ImportLeadsOptions): Promise<ImportLeadsResult> {
  const log = options.log ?? (() => undefined);
  const call = options.fetchImpl ?? fetch;
  const target = checkTarget(options.url, options.allowRemote === true);
  if (!target.ok) throw new Error(target.reason);
  if (!options.token) throw new Error("WH_API_TOKEN is not set");
  const raw: unknown = JSON.parse(await readFile(options.file, "utf8"));
  const leads = Array.isArray(raw) ? raw : (raw as { leads?: unknown } | null)?.leads;
  if (!Array.isArray(leads) || leads.length === 0) throw new Error("the file is not a list of leads");
  const headers = { authorization: `Bearer ${options.token}`, "x-wh-member": options.member, "content-type": "application/json" };
  const post = async (body: unknown): Promise<Record<string, number | null>> => {
    const res = await call(`${target.base}/v1/property/leads/import`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const answer = (await res.json().catch(() => ({}))) as { imported?: Record<string, number | null>; reason?: string };
    // The runner's reason names a lead by its place in the call and the field at fault, never by its address.
    if (!res.ok || !answer.imported) throw new Error(`the runner answered ${res.status}${answer.reason ? `: ${answer.reason}` : ""}`);
    return answer.imported;
  };
  const result: ImportLeadsResult = { leads: leads.length, calls: 0, added: 0, changed: 0, unchanged: 0, dropped: null, counts: { total: 0, offList: 0, cells: [] }, matches: false, differences: [] };
  for (let at = 0; at < leads.length; at += CHUNK) {
    const piece = leads.slice(at, at + CHUNK);
    let imported: Record<string, number | null>;
    try {
      imported = await post({ version: options.version, leads: piece });
    } catch (err) {
      throw new Error(`leads ${at + 1} to ${at + piece.length}: ${(err as Error).message}. The pieces before this one were stored; none was marked complete.`);
    }
    result.calls += 1;
    result.added += Number(imported.added);
    result.changed += Number(imported.changed);
    result.unchanged += Number(imported.unchanged);
    log(`leads ${at + 1} to ${at + piece.length}: ${imported.added} added, ${imported.changed} changed, ${imported.unchanged} unchanged`);
  }
  if (options.complete !== false) {
    result.dropped = Number((await post({ version: options.version, complete: true })).dropped ?? 0);
    log(`version ${options.version} marked complete: ${result.dropped} leads it does not name are no longer on the list`);
  }
  // Read the counts back and hold them against the file.
  const res = await call(`${target.base}/v1/property/leads/counts`, { headers, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`the counts could not be read back: the runner answered ${res.status}`);
  result.counts = ((await res.json()) as { counts: ImportLeadsResult["counts"] }).counts;
  const key = (market: unknown, sell: unknown, profit: unknown) => `${String(market)} sell ${String(sell)} profit ${String(profit)}`;
  const inFile = new Map<string, number>();
  for (const l of leads as { market?: unknown; sell_rating?: unknown; profit_rating?: unknown }[]) inFile.set(key(l.market, l.sell_rating, l.profit_rating), (inFile.get(key(l.market, l.sell_rating, l.profit_rating)) ?? 0) + 1);
  const held = new Map(result.counts.cells.map((c) => [key(c.market, c.sell, c.profit), c.n]));
  for (const name of new Set([...inFile.keys(), ...held.keys()])) {
    if ((inFile.get(name) ?? 0) !== (held.get(name) ?? 0)) result.differences.push(`${name}: the file has ${inFile.get(name) ?? 0}, the runner has ${held.get(name) ?? 0}`);
  }
  // Without "complete", leads from an earlier list are still on it, so the totals are only held to the file when the list was completed.
  result.matches = options.complete === false ? [...inFile].every(([name, n]) => (held.get(name) ?? 0) >= n) : result.differences.length === 0 && result.counts.total === leads.length;
  return result;
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) throw new Error(`not understood: ${arg}`);
    const name = arg.slice(2);
    if (name === "allow-remote" || name === "no-complete") out[name] = true;
    else { out[name] = argv[i + 1] ?? ""; i += 1; }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const need = (name: string): string => { const v = args[name]; if (typeof v !== "string" || !v) throw new Error(`--${name} is needed`); return v; };
    const result = await importLeadsFile({
      file: need("file"), version: need("version"), url: need("url"), member: need("member"), token: process.env.WH_API_TOKEN ?? "",
      allowRemote: args["allow-remote"] === true, complete: args["no-complete"] !== true, log: (line) => console.log(line),
    });
    console.log(`${result.leads} leads in the file, sent in ${result.calls} calls: ${result.added} added, ${result.changed} changed, ${result.unchanged} unchanged.`);
    console.log(`The runner now has ${result.counts.total} leads on the list and ${result.counts.offList} kept that are no longer on it.`);
    for (const c of result.counts.cells) console.log(`  ${c.market === "on" ? "for sale    " : "not for sale"}  likely to sell ${c.sell}  profit ${c.profit}  ${c.n}`);
    if (result.matches) console.log("The counts match the file.");
    else {
      console.error(`THE COUNTS DO NOT MATCH THE FILE:\n  ${result.differences.join("\n  ") || `the file has ${result.leads} leads and the list has ${result.counts.total}`}`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error((err as Error).message);
    console.error("Usage: WH_API_TOKEN=... npm run import-leads -- --file <leads.json> --version <label> --url http://127.0.0.1:<port> --member <owner's member id> [--no-complete] [--allow-remote]");
    process.exitCode = 1;
  }
}
