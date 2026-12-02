/* eslint-disable @typescript-eslint/no-require-imports -- electron-builder kancası CommonJS olarak yüklenir */
// electron-builder paketlemeden sonra çalışır.
// Next.js (Turbopack) sunucu tarafındaki harici paketleri .next/node_modules altında kısaltılmış adlarla (ör. pg-5877…)
// bağlantı olarak tutar; electron-builder alt klasördeki node_modules'u kopyalamaz. Her biri için asıl pakete yönlendiren
// küçük bir paket yazılır (Windows'ta bağlantı gerekmez).
const fs = require("node:fs");
const path = require("node:path");

function entries(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith("@") && e.isDirectory()) {
      for (const s of fs.readdirSync(path.join(dir, e.name))) out.push(`${e.name}/${s}`);
    } else out.push(e.name);
  }
  return out;
}

exports.default = async function afterPack(ctx) {
  const projectDir = ctx.packager.projectDir;
  const src = path.join(projectDir, ".next", "node_modules");
  if (!fs.existsSync(src)) return;
  const appDir = path.join(ctx.appOutDir, "resources", "app");
  const dst = path.join(appDir, ".next", "node_modules");
  for (const name of entries(src)) {
    const real = fs.realpathSync(path.join(src, name));
    const pkgName = JSON.parse(fs.readFileSync(path.join(real, "package.json"), "utf8")).name;
    if (!fs.existsSync(path.join(appDir, "node_modules", ...pkgName.split("/"), "package.json"))) {
      throw new Error(`Paketlenen programda ${pkgName} yok (.next/node_modules/${name} için gerekli)`);
    }
    const dir = path.join(dst, ...name.split("/"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", main: "index.js" }));
    fs.writeFileSync(path.join(dir, "index.js"), `module.exports = require(${JSON.stringify(pkgName)});\n`);
    console.log(`  • .next/node_modules/${name} -> ${pkgName}`);
  }
};
