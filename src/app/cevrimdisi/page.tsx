export const metadata = { title: "Bağlantı yok" };

export default function Offline() {
  return (
    <main className="dar">
      <h1>İnternet bağlantısı yok</h1>
      <p>KAF, güvenlik nedeniyle finansal bilgileri cihazınızda saklamaz. Bağlantınız gelince sayfayı yenileyin.</p>
    </main>
  );
}
