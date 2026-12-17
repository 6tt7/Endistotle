// Endistotle bookmarklet — readable source.
//
// Runs in the CURRENT tab's origin, so it works on any https site you're on,
// with no hosting and no extension (ideal for a locked-down Chromebook).
// It can only touch the origin of the page it runs on — same browser limit
// as everything else here.
//
// Install: create a new bookmark, put the one-line javascript: string from the
// bottom of this file in the URL field. Then visit a site and click it.

(async () => {
  try {
    const origin = location.origin;
    let sw = 0;
    if (self.isSecureContext && navigator.serviceWorker) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const r of regs) { await r.unregister(); sw++; }
    }
    let ch = 0;
    if (window.caches) {
      const keys = await caches.keys();
      for (const k of keys) { await caches.delete(k); ch++; }
    }
    try { localStorage.clear(); sessionStorage.clear(); } catch (_) {}
    let idb = 0;
    if (window.indexedDB && indexedDB.databases) {
      const dbs = await indexedDB.databases();
      for (const d of dbs) { try { indexedDB.deleteDatabase(d.name); idb++; } catch (_) {} }
    }
    alert(
      "Endistotle @ " + origin +
      "\nServiceWorkers unregistered: " + sw +
      "\nCaches deleted: " + ch +
      "\nIndexedDB dropped: " + idb +
      "\nlocal/session storage cleared." +
      "\n\nReload the page to confirm."
    );
  } catch (e) {
    alert("Endistotle error: " + e.message);
  }
})();

/* ---- Minified, paste this whole line (including `javascript:`) into a bookmark's URL ----

javascript:(async()=>{try{const o=location.origin;let s=0;if(self.isSecureContext&&navigator.serviceWorker){const r=await navigator.serviceWorker.getRegistrations();for(const g of r){await g.unregister();s++}}let c=0;if(window.caches){const k=await caches.keys();for(const x of k){await caches.delete(x);c++}}try{localStorage.clear();sessionStorage.clear()}catch(e){}let d=0;if(window.indexedDB&&indexedDB.databases){const b=await indexedDB.databases();for(const x of b){try{indexedDB.deleteDatabase(x.name);d++}catch(e){}}}alert('Endistotle @ '+o+'\nServiceWorkers unregistered: '+s+'\nCaches deleted: '+c+'\nIndexedDB dropped: '+d+'\nlocal/session storage cleared.\n\nReload to confirm.')}catch(e){alert('Endistotle error: '+e.message)}})();

*/
