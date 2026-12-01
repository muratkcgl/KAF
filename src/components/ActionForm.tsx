"use client";

import { startTransition, useActionState, useEffect, useRef, type ReactNode } from "react";
import type { ActionResult } from "@/lib/web/action-result";

export interface ActionData {
  url?: string;
  codes?: string[];
}

type Action = (prev: ActionResult<ActionData>, form: FormData) => Promise<ActionResult<ActionData>>;

/**
 * Sunucu eylemine bağlı form. Sonucu (hata, başarı, tek seferlik bağlantı veya kodlar) formun
 * altında gösterir. JavaScript kapalıyken de form çalışır.
 */
export function ActionForm({
  action,
  children,
  submitLabel,
  danger,
  resetOnSuccess = true,
  className,
}: {
  action: Action;
  children?: ReactNode;
  submitLabel: string;
  danger?: boolean;
  resetOnSuccess?: boolean;
  className?: string;
}) {
  const [state, formAction, pending] = useActionState<ActionResult<ActionData>, FormData>(action, { status: "idle" });
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (state.status === "ok" && resetOnSuccess) ref.current?.reset();
  }, [state, resetOnSuccess]);
  return (
    <form
      ref={ref}
      action={formAction}
      className={className ?? "form"}
      onSubmit={(e) => {
        // React formu her gönderimden sonra temizler; hata durumunda kullanıcının girdiği bilgiler kaybolmasın.
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        startTransition(() => formAction(data));
      }}
    >
      {children}
      <button type="submit" disabled={pending} className={danger ? "btn btn-danger" : "btn"}>
        {pending ? "İşleniyor…" : submitLabel}
      </button>
      <div aria-live="polite">
        {state.status === "error" && (
          <p className="alert alert-error" role="alert">
            {state.message}
            {state.needsStepUp && (
              <>
                {" "}
                <a href="#adim-dogrulama">Kodu buradan girin.</a>
              </>
            )}
          </p>
        )}
        {state.status === "ok" && state.message && <p className="alert alert-ok">{state.message}</p>}
        {state.status === "ok" && state.data?.url && (
          <div className="alert alert-ok">
            <p>Bu bağlantı yalnızca şimdi gösterilir. Kopyalayıp kişiye güvenli bir kanaldan iletin:</p>
            <input className="mono" readOnly value={state.data.url} onFocus={(e) => e.currentTarget.select()} aria-label="Bağlantı" />
          </div>
        )}
        {state.status === "ok" && state.data?.codes && (
          <div className="alert alert-ok">
            <p>
              <strong>Kurtarma kodlarınız.</strong> Telefonunuzu kaybederseniz giriş için bunlar gerekir. Her biri bir kez
              kullanılır. Şimdi bir yere yazın veya yazdırın; bir daha gösterilmeyecek.
            </p>
            <ol className="codes mono" data-testid="kurtarma-kodlari">
              {state.data.codes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ol>
          </div>
        )}
      </div>
    </form>
  );
}
