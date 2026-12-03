"use client";

import { useState } from "react";
import { requestHouseLink } from "@/app/actions/houseSignIn";
import { Bar, Head } from "@/components/property/common";
import { ROOM } from "@/components/property/tabs";

export function SignIn({ expired }: { expired: boolean }) {
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    if (state === "sending" || !email.trim()) return;
    setState("sending");
    // The answer is the same whatever the address: nothing here can tell whether it is on the list.
    await requestHouseLink(email, name).catch(() => undefined);
    setState("sent");
  };
  return (
    <div className={ROOM}>
      <div className="wrap">
        <Bar />
        <Head title="Sign in">Private. Type your email address and a sign-in link is sent to it. There is no password.</Head>
        {state === "sent" ? (
          <div className="glass setup narrow"><p role="status">If a link can be sent to that address, it is on its way. It works for 15 minutes. One link a minute at most.</p></div>
        ) : (
          <form onSubmit={send} className="glass setup narrow">
            {expired && state === "idle" && <p role="alert"><b>That link has expired or was not valid. Ask for a new one.</b></p>}
            <label>Your email address<input type="email" name="email" autoComplete="email" inputMode="email" required maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Your name, if you are new<input type="text" name="name" autoComplete="name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></label>
            <div className="actions"><button type="submit" className="btn primary" disabled={state === "sending"}>{state === "sending" ? "Sending…" : "Email me a sign-in link"}</button></div>
            <p className="small">If you are new, your account is set up by us before it opens.</p>
          </form>
        )}
      </div>
    </div>
  );
}
