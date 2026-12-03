"use client";

/* The owner's list of who has asked to sign in, and the yes or no to each. In the Property room's own look.
   Approving attaches one address to one client's tenant as one member there. Revoking takes effect at once. */

import { useCallback, useEffect, useState } from "react";
import { Bar, Head } from "./common";
import { ROOM } from "./tabs";

interface Account { id: string; email: string; name: string | null; status: string; verified: boolean; tenant: string | null; member: string | null; askedAt: string }

export function Accounts({ tenants }: { tenants: string[] }) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [said, setSaid] = useState("");
  const [form, setForm] = useState<Record<string, { tenant: string; member: string }>>({});
  const fetchAccounts = useCallback(async (): Promise<Account[] | null> => {
    const res = await fetch("/api/house/v1/accounts", { cache: "no-store" }).catch(() => null);
    return res?.ok ? ((await res.json()) as { accounts: Account[] }).accounts : null;
  }, []);
  const apply = useCallback((list: Account[] | null) => { if (list) setAccounts(list); else setSaid("The list could not be loaded just now."); }, []);
  const load = useCallback(async () => apply(await fetchAccounts()), [apply, fetchAccounts]);
  useEffect(() => {
    let live = true;
    void fetchAccounts().then((list) => { if (live) apply(list); });
    return () => { live = false; };
  }, [apply, fetchAccounts]);
  const post = async (path: string, body: unknown) => {
    setSaid("");
    const res = await fetch(`/api/house/v1/accounts/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    const answer = (await res?.json().catch(() => ({}))) as { reason?: string } | undefined;
    if (!res?.ok) setSaid(answer?.reason === "address_not_verified" ? "They have not opened their sign-in link yet, so the address is not known to be theirs." : answer?.reason === "no_runner_for_that_tenant" ? "That tenant has no runner of its own set up on the site." : `Not done: ${answer?.reason ?? "it could not be reached"}.`);
    await load();
  };
  const of = (a: Account) => form[a.id] ?? { tenant: a.tenant ?? tenants[0] ?? "", member: a.member ?? "" };
  return (
    <div className={ROOM}>
      <div className="wrap">
        <Bar tag="Sign-ups"><a className="linkbtn" href="/house">Back to my house</a></Bar>
        <Head title="Who has asked to sign in.">A new person can see nothing until you attach their address to a client&apos;s tenant. Who they are is the address their link went to, never the name they typed.</Head>
        <section className="mid" style={{ display: "grid", gap: 12 }}>
          {said && <p role="alert"><b>{said}</b></p>}
          {accounts === null ? <article className="glass need"><p className="small">Loading…</p></article> : accounts.length === 0 ? <article className="glass need"><p className="small">Nobody has asked yet.</p></article> : accounts.map((a) => (
            <article key={a.id} className="glass need">
              <div className="sheethead" style={{ alignItems: "center" }}>
                <div style={{ minWidth: 0 }}><span className="addr">{a.email}</span><p className="small" style={{ marginTop: 3 }}>Typed name: {a.name ?? "none"} · asked {new Date(a.askedAt).toLocaleDateString("en-GB")}</p></div>
                <span className={`pill ${a.status === "approved" ? "g" : a.status === "pending" && a.verified ? "w" : "q"}`}>{a.status === "approved" ? `Approved: ${a.tenant}` : a.status === "pending" ? (a.verified ? "Waiting for you" : "Has not opened the link") : "Revoked"}</span>
              </div>
              {a.status !== "approved" && (
                <div className="fields-grid">
                  <label>Client&apos;s tenant<input list="tenants" value={of(a).tenant} onChange={(e) => setForm({ ...form, [a.id]: { ...of(a), tenant: e.target.value } })} /></label>
                  <label>Their member id there<input placeholder="from that runner's start-up log" value={of(a).member} onChange={(e) => setForm({ ...form, [a.id]: { ...of(a), member: e.target.value.trim() } })} /></label>
                </div>
              )}
              <div className="actions">
                {a.status !== "approved" && <button type="button" className="btn primary" disabled={!a.verified || !of(a).tenant || !of(a).member} onClick={() => post(`${a.id}/approve`, of(a))}>Approve</button>}
                {a.status !== "revoked" && <button type="button" className="btn" onClick={() => post(`${a.id}/revoke`, {})}>Revoke</button>}
              </div>
            </article>
          ))}
          <datalist id="tenants">{tenants.map((t) => <option key={t} value={t} />)}</datalist>
        </section>
      </div>
    </div>
  );
}
