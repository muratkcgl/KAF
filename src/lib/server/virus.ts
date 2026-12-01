import net from "node:net";

/**
 * ClamAV (clamd) ile virüs taraması, INSTREAM komutu (tasarım belgesi: dosya yüklemelerinde virüs taraması).
 * Ayarlıysa tarama yapılamazsa dosya kabul edilmez (güvenli tarafta kalınır).
 */
export interface ScanResult { clean: boolean; signature?: string }

export function clamavTarget(): { host: string; port: number } | null {
  const host = process.env.KAF_CLAMAV_HOST;
  if (!host) return null;
  return { host, port: Number(process.env.KAF_CLAMAV_PORT ?? 3310) };
}

export function scanBuffer(data: Buffer, target: { host: string; port: number }, timeoutMs = 30_000): Promise<ScanResult> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(target);
    let reply = "";
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("Virüs taraması zaman aşımına uğradı")); }, timeoutMs);
    sock.on("connect", () => {
      sock.write("zINSTREAM\0");
      for (let i = 0; i < data.length; i += 64 * 1024) {
        const chunk = data.subarray(i, i + 64 * 1024);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(chunk.length);
        sock.write(len);
        sock.write(chunk);
      }
      sock.write(Buffer.alloc(4));
    });
    sock.on("data", (c: Buffer) => { reply += c.toString("utf8"); });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
    sock.on("close", () => {
      clearTimeout(timer);
      const r = reply.replace(/\0/g, "").trim();
      if (/^stream: OK$/.test(r)) resolve({ clean: true });
      else if (/FOUND$/.test(r)) resolve({ clean: false, signature: r.replace(/^stream:\s*/, "").replace(/\s*FOUND$/, "") });
      else reject(new Error(`Virüs tarayıcısından beklenmeyen yanıt: ${r.slice(0, 200)}`));
    });
  });
}
