/**
 * Removes the service worker of earlier versions, and what it stored. The app registers none now.
 *
 * Every root layout runs this on load. public/sw.js removes the worker too, but a browser can keep
 * that file waiting behind the old worker for many visits. Unregistering from the page doesn't wait:
 * the old worker keeps only the page that is open. What it stores until then, a later load deletes.
 */
export const REMOVE_SERVICE_WORKER_SCRIPT = `(function(){
  var ignore = function(){};
  if (navigator.serviceWorker) {
    navigator.serviceWorker.getRegistrations().then(function(all){
      return Promise.all(all.map(function(one){ return one.unregister(); }));
    }).catch(ignore);
  }
  if (window.caches) {
    caches.keys().then(function(names){
      return Promise.all(names.map(function(name){
        return name.indexOf('pagespace-') === 0 ? caches.delete(name) : false;
      }));
    }).catch(ignore);
  }
})();`;
