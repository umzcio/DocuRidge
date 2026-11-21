// Runs a sender-written field pattern against what a signer has typed, off
// the page's main thread (src/lib/fields/pattern-client.ts starts and ends
// this worker). A static file because the page's Content-Security-Policy
// allows scripts from this origin only, so no blob: or data: worker.
self.onmessage = function (event) {
  var id = event.data.id;
  var result;
  try {
    result = new RegExp(event.data.pattern).test(event.data.value) ? 'match' : 'mismatch';
  } catch (err) {
    result = 'invalid';
  }
  self.postMessage({ id: id, result: result });
};
// Fetched and running: the page times a check from here, not from when it
// asked for this file.
self.postMessage({ ready: true });
