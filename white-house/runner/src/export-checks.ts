import { rename, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { checkTarget } from "./import-leads.js";

/**
 * Read back every quick check, grade of works and note saved on a desk, as JSON, for the list's maker to fold in:
 *
 *   WH_API_TOKEN=... npm run export-checks -- --url http://127.0.0.1:8080 --member <the owner's member id there> --out checks_answers.json
 *
 * Asked of the runner as import-leads asks it: the token from the environment (never the command line, never printed),
 * the member named, and THIS MACHINE ONLY unless --allow-remote is given, and then only over https.
 * The file is written whole or not at all. Only counts are printed.
 */

export interface ExportChecksOptions {
  url: string;
  token: string;
  member: string;
  out: string;
  allowRemote?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface ExportChecksResult { houses: number; checked: number; graded: number; noted: number; out: string }

export async function exportChecks(options: ExportChecksOptions): Promise<ExportChecksResult> {
  const call = options.fetchImpl ?? fetch;
  const target = checkTarget(options.url, options.allowRemote === true);
  if (!target.ok) throw new Error(target.reason);
  if (!options.token) throw new Error("WH_API_TOKEN is not set");
  if (!options.out) throw new Error("--out is needed");
  const res = await call(`${target.base}/v1/property/checks`, {
    headers: { authorization: `Bearer ${options.token}`, "x-wh-member": options.member }, signal: AbortSignal.timeout(60_000),
  });
  const answer = (await res.json().catch(() => ({}))) as { houses?: { answers: Record<string, unknown>; note: string | null }[]; reason?: string };
  if (!res.ok || !Array.isArray(answer.houses)) throw new Error(`the runner answered ${res.status}${answer.reason ? `: ${answer.reason}` : ""}. Nothing was written.`);
  const houses = answer.houses;
  const body = JSON.stringify({ exportedAt: (options.now ?? (() => new Date()))().toISOString(), runner: target.base, houses }, null, 1);
  const partial = `${options.out}.partial`;
  await writeFile(partial, `${body}\n`, { mode: 0o600 });
  await rename(partial, options.out);
  return {
    houses: houses.length,
    checked: houses.filter((h) => Object.keys(h.answers).some((k) => k !== "works")).length,
    graded: houses.filter((h) => "works" in h.answers).length,
    noted: houses.filter((h) => h.note).length,
    out: options.out,
  };
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) throw new Error(`not understood: ${arg}`);
    const name = arg.slice(2);
    if (name === "allow-remote") out[name] = true;
    else { out[name] = argv[i + 1] ?? ""; i += 1; }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const need = (name: string): string => { const v = args[name]; if (typeof v !== "string" || !v) throw new Error(`--${name} is needed`); return v; };
    const r = await exportChecks({ url: need("url"), member: need("member"), out: need("out"), token: process.env.WH_API_TOKEN ?? "", allowRemote: args["allow-remote"] === true });
    console.log(`${r.houses} houses with answers written to ${r.out}: ${r.checked} with quick checks, ${r.graded} with the works, ${r.noted} with a note.`);
  } catch (err) {
    console.error((err as Error).message);
    console.error("Usage: WH_API_TOKEN=... npm run export-checks -- --url http://127.0.0.1:<port> --member <owner's member id> --out <file.json> [--allow-remote]");
    process.exitCode = 1;
  }
}
