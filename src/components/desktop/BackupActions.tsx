"use client";

import { useState } from "react";

interface KafBridge {
  copyLatestBackup(): Promise<{ ok: boolean; message: string }>;
  backupNow(): Promise<{ ok: boolean; message: string }>;
  restoreBackup(password: string): Promise<{ ok: boolean; message: string; checks?: { label: string; ok: boolean; detail?: string }[] }>;
}

function bridge(): KafBridge | null {
  return (globalThis as unknown as { kaf?: KafBridge }).kaf ?? null;
}

/** Yedek düğmeleri. İşleri masaüstü programının kendisi yapar (dosya seçme penceresi, veritabanını durdurma). */
export function BackupActions() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string; checks?: { label: string; ok: boolean; detail?: string }[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const k = bridge();
  if (!k) return <p className="alert alert-warn">Yedek işlemleri yalnızca KAF masaüstü programının penceresinde çalışır.</p>;
  const run = async (fn: () => Promise<{ ok: boolean; message: string; checks?: { label: string; ok: boolean; detail?: string }[] }>) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      setMsg({ ok: r.ok, text: r.message, checks: r.checks });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section className="kart">
        <h2>USB belleğe kopyala</h2>
        <p>USB belleği takın, düğmeye basın ve açılan pencerede USB belleği seçin. En son yedek oraya kopyalanır.</p>
        <button className="btn" disabled={busy} onClick={() => run(() => k.copyLatestBackup())}>Son yedeği USB belleğe kopyala</button>
      </section>
      <section className="kart">
        <h2>Şimdi yedek al</h2>
        <p className="muted">Program kapanırken zaten yedek alır. Önemli bir girişten sonra hemen yedek isterseniz kullanın; program birkaç saniye duraklar.</p>
        <button className="btn" disabled={busy} onClick={() => run(() => k.backupNow())}>Şimdi yedek al</button>
      </section>
      <section className="kart">
        <h2>Yedekten geri yükle</h2>
        <p>
          Bilgisayar değiştiğinde veya veriler bozulduğunda kullanılır. Yedeğin alındığı tarihteki yönetici şifresini yazın,
          sonra yedek dosyasını seçin. Yedek önce denetlenir; geçerse mevcut veriler silinmeden kenara alınır.
        </p>
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => k.restoreBackup(password));
          }}
        >
          <label>
            Yedeğin şifresi
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="off" />
          </label>
          <button className="btn btn-danger" type="submit" disabled={busy || password.length === 0}>Yedek dosyasını seç ve geri yükle</button>
        </form>
      </section>
      <div aria-live="polite">
        {busy && <p className="alert">İşleniyor, lütfen bekleyin…</p>}
        {msg && (
          <div className={msg.ok ? "alert alert-ok" : "alert alert-error"} role="status">
            <p>{msg.text}</p>
            {msg.checks && (
              <ul>
                {msg.checks.map((c) => <li key={c.label}>{c.ok ? "✓" : "✗"} {c.label}{c.detail ? ` (${c.detail})` : ""}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
    </>
  );
}
