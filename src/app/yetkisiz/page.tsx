import Link from "next/link";

export const metadata = { title: "Yetkiniz yok" };

export default function Forbidden() {
  return (
    <main className="dar">
      <h1>Bu sayfa için yetkiniz yok</h1>
      <p>Bu işlem rolünüze açık değil. Bir hata olduğunu düşünüyorsanız fon yöneticisiyle görüşün.</p>
      <p><Link href="/">Ana sayfaya dön</Link></p>
    </main>
  );
}
