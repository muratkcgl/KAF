"use client";

import { useEffect, useState } from "react";

/** Bu cihazda PWA push bildirimlerini açar veya kapatır. iOS'ta yalnızca ana ekrana eklenmiş uygulamada çalışır. */
export function PushToggle({ publicKey, subscribe, unsubscribe }: {
  publicKey: string | null;
  subscribe: (sub: unknown) => Promise<{ ok: boolean; message: string }>;
  unsubscribe: (endpoint: string) => Promise<{ ok: boolean; message: string }>;
}) {
  const [state, setState] = useState<"yukleniyor" | "desteklenmiyor" | "acik" | "kapali">("yukleniyor");
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      if (!publicKey || !("serviceWorker" in navigator) || !("PushManager" in window)) return setState("desteklenmiyor");
      const reg = await navigator.serviceWorker.ready;
      setState((await reg.pushManager.getSubscription()) ? "acik" : "kapali");
    })().catch(() => setState("desteklenmiyor"));
  }, [publicKey]);
  if (state === "yukleniyor") return null;
  if (state === "desteklenmiyor") {
    return <p className="muted" data-testid="push-durumu">Bu cihazda push bildirimi kullanılamıyor{publicKey ? " (iPhone'da önce uygulamayı ana ekrana ekleyin)" : " (sunucuda henüz ayarlanmadı)"}. Önemli bildirimler e-postayla da gelir.</p>;
  }
  const toggle = async () => {
    setMsg(null);
    const reg = await navigator.serviceWorker.ready;
    if (state === "acik") {
      const s = await reg.pushManager.getSubscription();
      if (s) {
        const r = await unsubscribe(s.endpoint);
        await s.unsubscribe();
        setMsg(r.message);
      }
      setState("kapali");
      return;
    }
    if ((await Notification.requestPermission()) !== "granted") return setMsg("Bildirim izni verilmedi.");
    const key = Uint8Array.from(atob(publicKey!.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(publicKey!.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const r = await subscribe(s.toJSON());
    if (!r.ok) await s.unsubscribe();
    setMsg(r.message);
    setState(r.ok ? "acik" : "kapali");
  };
  return (
    <div data-testid="push-durumu">
      <p>Bu cihazda bildirimler: <strong>{state === "acik" ? "açık" : "kapalı"}</strong></p>
      <button type="button" className="btn" onClick={() => toggle().catch((e) => setMsg(String(e)))}>{state === "acik" ? "Bu cihazda kapat" : "Bu cihazda aç"}</button>
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}
