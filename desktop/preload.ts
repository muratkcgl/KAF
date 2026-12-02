/**
 * Pencereye açılan dar köprü: yalnızca üç yedek işlemi. Sayfa Node.js'e veya dosyalara doğrudan erişemez.
 */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("kaf", {
  copyLatestBackup: () => ipcRenderer.invoke("kaf:copyLatestBackup"),
  backupNow: () => ipcRenderer.invoke("kaf:backupNow"),
  restoreBackup: (password: string) => ipcRenderer.invoke("kaf:restoreBackup", String(password)),
});
