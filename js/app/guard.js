// Leaving MacroCut while it's making a video loses that video: the render lives in this page's memory until it's
// finished (and the file's index is only written at the very end), and Chrome won't keep a page with live video
// encoders in its back/forward cache, so going Forward again just loads a fresh MacroCut.
// While something holds the page:
//   • Back stays in MacroCut. A spare history entry (same address) takes the Back press, and a note says why.
//   • Anything else that would leave (reload, closing the tab, typing an address, or a second Back that Chrome sends
//     past the spare entry) asks "Leave site?" first.
// Holds nest (a batch holds the page across all its clips); the spare entry is taken away after the last one, so Back
// works normally again straight after.

const SPARE = { macrocutSpare: 1 };
const holds = [];           // the note to show for each current hold, newest last
let wired = false;
let backPending = false;    // we called history.back() to take the spare entry away: the next popstate is ours
let noteTimer = null;

const onSpare = () => !!(history.state && history.state.macrocutSpare);
function addSpare() { try { history.pushState(SPARE, ''); } catch (e) { /* history blocked: "Leave site?" still asks */ } }
function askFirst(e) { e.preventDefault(); e.returnValue = ''; return ''; }

function say(msg) {
  let el = document.getElementById('guardNote');
  if (!el) {
    el = Object.assign(document.createElement('div'), { id: 'guardNote', className: 'guard-note' });
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.textContent = msg; el.style.display = 'block';
  clearTimeout(noteTimer); noteTimer = setTimeout(() => { el.style.display = 'none'; }, 5000);
}

function wire() {
  if (wired) return; wired = true;
  window.addEventListener('popstate', () => {
    if (backPending) {   // our own step back off the spare entry; if a new hold started meanwhile, it needs one again
      backPending = false;
      if (holds.length && !onSpare()) addSpare();
      return;
    }
    if (!holds.length) return;
    if (!onSpare()) addSpare();   // Back used up the spare entry: put another one in its place
    say(holds[holds.length - 1]);
  });
}

// Hold the page while `msg` is true of it. Returns release(); calling it more than once does nothing.
export function holdPage(msg) {
  wire();
  holds.push(msg);
  if (holds.length === 1) {
    window.addEventListener('beforeunload', askFirst);
    if (!backPending && !onSpare()) addSpare();
  }
  let released = false;
  return () => {
    if (released) return; released = true;
    holds.splice(holds.lastIndexOf(msg), 1);
    if (holds.length) return;
    window.removeEventListener('beforeunload', askFirst);
    if (onSpare() && !backPending) { backPending = true; history.back(); }
  };
}

export const pageHeld = () => holds.length > 0;
