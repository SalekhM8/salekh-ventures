"use client";

import { useState } from "react";
import { requestHouseLink } from "@/app/actions/houseSignIn";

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
    <main className="flex min-h-dvh items-center justify-center bg-[#FBF3EE] px-4 text-[#1A1310]">
      <div className="w-full max-w-md rounded-3xl border border-[#E9D3C8] bg-white p-7">
        <h1 className="font-[family-name:var(--font-fraunces)] text-4xl font-light tracking-tight">The White House.</h1>
        <p className="mt-3 text-[15px] leading-relaxed text-[#4a3b34]">
          Private. Type your email address and a sign-in link is sent to it. There is no password. If you are new, your account is set up by us before it opens.
        </p>
        {expired && state === "idle" && (
          <p role="alert" className="mt-3 text-[14px] font-medium text-[#9a2c1c]">That link has expired or was not valid. Ask for a new one.</p>
        )}
        {state === "sent" ? (
          <p role="status" className="mt-5 text-[15px] leading-relaxed">
            If a link can be sent to that address, it is on its way. It works for 15 minutes. One link a minute at most.
          </p>
        ) : (
          <form onSubmit={send} className="mt-5">
            <label htmlFor="house-name" className="block text-[13px] font-semibold text-[#4a3b34]">Your name (if you are new)</label>
            <input
              id="house-name" type="text" name="name" autoComplete="name" maxLength={120}
              value={name} onChange={(e) => setName(e.target.value)}
              className="mb-3 mt-1.5 min-h-12 w-full rounded-xl border border-[#E9D3C8] bg-white px-4 text-[16px] text-[#1A1310] outline-none focus:border-[#1A1310]"
            />
            <label htmlFor="house-email" className="block text-[13px] font-semibold text-[#4a3b34]">Your email address</label>
            <input
              id="house-email" type="email" name="email" autoComplete="email" inputMode="email" required maxLength={254}
              value={email} onChange={(e) => setEmail(e.target.value)}
              className="mt-1.5 min-h-12 w-full rounded-xl border border-[#E9D3C8] bg-white px-4 text-[16px] text-[#1A1310] outline-none focus:border-[#1A1310]"
            />
            <button type="submit" disabled={state === "sending"} className="mt-3 min-h-12 w-full rounded-full bg-[#1A1310] px-5 text-[15px] font-semibold text-white disabled:opacity-50">
              {state === "sending" ? "Sending…" : "Email me a sign-in link"}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
