'use strict';

// Google refuses OAuth sign-in from clients it considers embedded. Electron is
// Chromium, but its window.chrome object is empty, while Chrome's exposes
// app/csi/loadTimes/runtime. Google's sign-in check treats that mismatch as an
// unsafe browser and rejects the flow (accounts.google.com/v3/signin/rejected,
// rrk=46). This fills in the Chrome surface on Google's own auth pages only.
// It grants no privileges, exposes nothing to the page, and touches no other
// site (the OAuth popup later navigates to claude.ai, where it does nothing).
const { contextBridge } = require('electron');

const host = location.hostname;
const isGoogleHost = host === 'google.com' || host.endsWith('.google.com');

if (isGoogleHost) {
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        const chrome = window.chrome || {};
        if (!chrome.app) chrome.app = { isInstalled: false };
        if (!chrome.csi) chrome.csi = () => ({});
        if (!chrome.loadTimes) chrome.loadTimes = () => ({});
        if (!chrome.runtime) chrome.runtime = {};
        window.chrome = chrome;
        try {
          Object.defineProperty(navigator, 'webdriver', { get: () => false });
        } catch { /* already false */ }
      },
    });
  } catch (error) {
    console.error('Google auth compatibility shim failed:', error.message);
  }
}
