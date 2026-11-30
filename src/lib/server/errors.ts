/** Kullanıcıya gösterilebilir, beklenen hata. Mesaj Türkçe ve sade olmalı. */
export class KafError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "KafError";
  }
}

export class YetkiHatasi extends KafError {
  constructor(message = "Bu işlem için yetkiniz yok.") {
    super("yetki_yok", message);
  }
}

export class OturumHatasi extends KafError {
  constructor(message = "Oturumunuz sona erdi. Lütfen yeniden giriş yapın.") {
    super("oturum_yok", message);
  }
}

export class AdimDogrulamaGerekli extends KafError {
  constructor() {
    super("adim_dogrulama_gerekli", "Bu işlem için doğrulama kodunuzu yeniden girmeniz gerekiyor.");
  }
}
