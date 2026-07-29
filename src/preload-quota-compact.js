const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("quotaCompactAPI", {
  onQuotaData: (callback) => ipcRenderer.on("quota-compact-data", (_event, data) => callback(data)),
});
