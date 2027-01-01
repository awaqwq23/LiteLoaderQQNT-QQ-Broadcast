"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("qq_voice", {
    contacts: refresh => ipcRenderer.invoke("qq_voice:contacts", refresh),
    send: target => ipcRenderer.invoke("qq_voice:send", target),
    export: request => ipcRenderer.invoke("qq_voice:export", request),
});
