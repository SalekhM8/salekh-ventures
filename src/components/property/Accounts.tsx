"use client";

/* The owner's list of who has asked to sign in, and the yes or no to each.
   NOT IN THE SIGNED-OFF DESIGNS: a plain working page in the same style, so the first client can be let in.
   Approving attaches one address to one client's tenant as one member there. Revoking takes effect at once. */

import { useCallback, useEffect, useState } from "react";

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
    <div className="prop">
      <header className="bar"><div className="brand">The White House<span>Sign-ups</span></div><div className="who"><a className="link" href="/house">Back to my house</a></div></header>
      <main className="wrap narrow">
        <h1>Who has asked to sign in.</h1>
        <p className="lede">A new person can see nothing until you attach their address to a client&apos;s tenant. Who they are is the address their link went to, never the name they typed.</p>
        {said && <p role="alert" className="state failed" style={{ marginTop: 12 }}>{said}</p>}
        {accounts === null ? <p className="small" style={{ marginTop: 16 }}>Loading…</p> : accounts.length === 0 ? <p className="small" style={{ marginTop: 16 }}>Nobody has asked yet.</p> : (
          <ul className="grid">
            {accounts.map((a) => (
              <li key={a.id} className="card">
                <div className="head" style={{ alignItems: "center" }}>
                  <div><div className="addr">{a.email}</div><div className="small" style={{ marginTop: 4 }}>Typed name: {a.name ?? "none"} · asked {new Date(a.askedAt).toLocaleDateString("en-GB")}</div></div>
                  <span className={`state ${a.status === "approved" ? "done" : a.status === "pending" ? "waiting" : "idle"}`}>{a.status === "approved" ? `Approved: ${a.tenant}` : a.status === "pending" ? (a.verified ? "Waiting for you" : "Has not opened the link") : "Revoked"}</span>
                </div>
                {a.status !== "approved" && (
                  <div className="two" style={{ marginTop: 4, gap: 10 }}>
                    <div><label className="flabel" htmlFor={`t-${a.id}`}>Client&apos;s tenant</label><input id={`t-${a.id}`} className="field" list="tenants" value={of(a).tenant} onChange={(e) => setForm({ ...form, [a.id]: { ...of(a), tenant: e.target.value } })} /></div>
                    <div><label className="flabel" htmlFor={`m-${a.id}`}>Their member id there</label><input id={`m-${a.id}`} className="field" placeholder="from that runner's start-up log" value={of(a).member} onChange={(e) => setForm({ ...form, [a.id]: { ...of(a), member: e.target.value.trim() } })} /></div>
                  </div>
                )}
                <div className="row" style={{ marginTop: 12 }}>
                  {a.status !== "approved" && <button type="button" className="pill s k" disabled={!a.verified || !of(a).tenant || !of(a).member} onClick={() => post(`${a.id}/approve`, of(a))}>Approve</button>}
                  {a.status !== "revoked" && <button type="button" className="pill s" onClick={() => post(`${a.id}/revoke`, {})}>Revoke</button>}
                </div>
              </li>
            ))}
          </ul>
        )}
        <datalist id="tenants">{tenants.map((t) => <option key={t} value={t} />)}</datalist>
      </main>
    </div>
  );
}
