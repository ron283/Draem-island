// רשת קודם: תמיד מנסה לטעון את הגרסה העדכנית מהשרת, כדי שעדכונים יופיעו מיד.
// רק אם אין חיבור, נטען עותק שמור של הדף. בקשות /api לא נשמרות אף פעם.
const CACHE="dream-island-v1";

self.addEventListener("install",e=>{
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(["./","./index.html"]).catch(()=>{})));
});

self.addEventListener("activate",e=>{
  e.waitUntil(
    caches.keys()
      .then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k))))
      .then(()=>self.clients.claim())
  );
});

self.addEventListener("fetch",e=>{
  const req=e.request;
  const url=new URL(req.url);
  if(req.method!=="GET"||url.origin!==location.origin||url.pathname.startsWith("/api"))return;

  e.respondWith(
    fetch(req).then(res=>{
      if(res&&res.ok){
        const copy=res.clone();
        caches.open(CACHE).then(c=>c.put(req,copy));
      }
      return res;
    }).catch(()=>caches.match(req).then(r=>r||caches.match("./index.html")))
  );
});
