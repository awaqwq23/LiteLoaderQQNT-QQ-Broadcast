"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("qq_broadcast", {
    greeting: (action, payload) => ipcRenderer.invoke("qq_broadcast:greeting", action, payload),
    onGreetingChanged: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on("qq_broadcast:greeting_changed", handler);
        return () => ipcRenderer.removeListener("qq_broadcast:greeting_changed", handler);
    },
    listStickers: () => ipcRenderer.invoke("qq_broadcast:listStickers"),
    previewSticker: token => ipcRenderer.invoke("qq_broadcast:previewSticker", token),
    pickStickers: tokens => ipcRenderer.invoke("qq_broadcast:pickStickers", tokens),
    loadChats: () => ipcRenderer.invoke("qq_broadcast:loadChats"),
    selectRecords: payload => ipcRenderer.invoke("qq_broadcast:selectRecords", payload),
    pickAttachments: () => ipcRenderer.invoke("qq_broadcast:pickAttachments"),
    importDraft: () => ipcRenderer.invoke("qq_broadcast:importDraft"),
    reportAuth: (info) => ipcRenderer.invoke("qq_broadcast:reportAuth", info),
    getState: () => ipcRenderer.invoke("qq_broadcast:getState"),
    refreshContacts: () => ipcRenderer.invoke("qq_broadcast:refreshContacts"),
    saveList: (payload) => ipcRenderer.invoke("qq_broadcast:saveList", payload),
    removeList: (payload) => ipcRenderer.invoke("qq_broadcast:removeList", payload),
    saveTask: (payload) => ipcRenderer.invoke("qq_broadcast:saveTask", payload),
    toggleTask: (payload) => ipcRenderer.invoke("qq_broadcast:toggleTask", payload),
    deleteTask: (payload) => ipcRenderer.invoke("qq_broadcast:deleteTask", payload),
    startBroadcast: (payload) => ipcRenderer.invoke("qq_broadcast:startBroadcast", payload),
    stopRun: (payload) => ipcRenderer.invoke("qq_broadcast:stopRun", payload),
    getRunDetails: (payload) => ipcRenderer.invoke("qq_broadcast:getRunDetails", payload),
    clearHistory: () => ipcRenderer.invoke("qq_broadcast:clearHistory"),
    updateSettings: (patch) => ipcRenderer.invoke("qq_broadcast:updateSettings", patch),
    importLegacy: (payload) => ipcRenderer.invoke("qq_broadcast:importLegacy", payload),
    onStateChanged: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on("qq_broadcast:state_changed", handler);
        return () => ipcRenderer.removeListener("qq_broadcast:state_changed", handler);
    },
    onAuthUpdated: (callback) => {
        const handler = (_event, data) => callback(data);
        ipcRenderer.on("qq_broadcast:auth_updated", handler);
        return () => ipcRenderer.removeListener("qq_broadcast:auth_updated", handler);
    },
});
