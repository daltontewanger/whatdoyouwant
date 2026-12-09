// The public site's moving parts: the hero phone's lean, the room story and
// the why tiles. All optional; the page reads fully without them.

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
document.documentElement.classList.add('js');

// ---- Hero: the phone leans a little toward the pointer and settles flat when
// it leaves. Only where a pointer hovers, and never under reduced motion.
function leanPhone() {
  const phone = document.getElementById('hero-phone');
  if (!phone || reduceMotion || !matchMedia('(hover: hover)').matches) return;
  const hero = phone.closest('section');
  hero.addEventListener('pointermove', event => {
    const box = phone.getBoundingClientRect();
    const x = (event.clientX - (box.left + box.width / 2)) / hero.offsetWidth;
    const y = (event.clientY - (box.top + box.height / 2)) / hero.offsetHeight;
    phone.style.setProperty('--ry', `${(x * 22).toFixed(1)}deg`);
    phone.style.setProperty('--rx', `${(-y * 14).toFixed(1)}deg`);
  });
  hero.addEventListener('pointerleave', () => {
    phone.style.removeProperty('--ry');
    phone.style.removeProperty('--rx');
  });
}

// ---- Room story: the step crossing the middle of the screen lights up and
// sets the scene. The scene is decorative; the steps carry the words.
function followStory() {
  const steps = [...document.querySelectorAll('.steps li')];
  const scenes = [...document.querySelectorAll('.scene')];
  if (!steps.length || !('IntersectionObserver' in window)) return;
  const show = step => {
    steps.forEach(item => item.classList.toggle('on', item === step));
    scenes.forEach(scene => scene.classList.toggle('on', scene.dataset.scene === step.dataset.step));
  };
  show(steps[0]);
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) show(entry.target);
  }, { rootMargin: '-45% 0px -45% 0px' });
  steps.forEach(step => observer.observe(step));
}

// ---- Why tiles: the opened tile grows into a panel with its fuller
// explanation, and shrinks back into place when closed. On wide screens the
// panel fills the grid; on phones it opens downward from the tile.
function openTiles() {
  const grid = document.getElementById('tiles');
  if (!grid) return;
  const stacked = matchMedia('(max-width: 760px)');
  const round = 'round 22px';
  // The panel's closed shape: exactly the tile it came from, measured inside
  // the panel's own box.
  const tileShape = (tile, panel) => {
    const p = panel.getBoundingClientRect();
    const t = tile.getBoundingClientRect();
    return `inset(${t.top - p.top}px ${p.right - t.right}px ${p.bottom - t.bottom}px ${t.left - p.left}px ${round})`;
  };
  // On phones the panel sits over the tile it came from, moved up just enough
  // to stay inside the grid.
  const placeOver = (tile, panel) => {
    const height = panel.offsetHeight;
    const room = Math.max(grid.offsetHeight, height);
    if (height > grid.offsetHeight) grid.style.minHeight = `${height}px`;
    panel.style.top = `${Math.max(0, Math.min(tile.offsetTop, room - height))}px`;
  };
  let current = null;

  const close = () => {
    if (!current) return;
    const { button, panel, tile } = current;
    current = null;
    button.setAttribute('aria-expanded', 'false');
    const finish = () => {
      panel.hidden = true;
      panel.style.clipPath = '';
      panel.style.top = '';
      grid.style.minHeight = '';
      button.focus();
    };
    panel.classList.remove('shown');
    grid.classList.remove('open');
    if (reduceMotion) return finish();
    panel.style.clipPath = tileShape(tile, panel);
    setTimeout(finish, 450);
  };

  for (const button of grid.querySelectorAll('.tile-open')) {
    const tile = button.closest('.tile');
    const panel = document.getElementById(button.getAttribute('aria-controls'));
    // Panels sit on the grid itself so they can cover every tile.
    const colors = getComputedStyle(tile);
    panel.style.background = colors.backgroundColor;
    panel.style.color = colors.color;
    grid.append(panel);
    const head = Object.assign(document.createElement('div'), { className: 'tile-more-head' });
    const title = Object.assign(document.createElement('h3'), { textContent: tile.querySelector('h3').textContent });
    title.setAttribute('aria-hidden', 'true');
    const done = Object.assign(document.createElement('button'), { type: 'button', className: 'tile-close', textContent: 'Close' });
    done.addEventListener('click', close);
    head.append(title, done);
    panel.prepend(head);

    button.addEventListener('click', () => {
      current = { button, panel, tile };
      button.setAttribute('aria-expanded', 'true');
      panel.hidden = false;
      if (stacked.matches) {
        placeOver(tile, panel);
      } else if (panel.scrollHeight > grid.offsetHeight) {
        // The grid grows if the explanation needs more room than the tiles took.
        grid.style.minHeight = `${panel.scrollHeight}px`;
      }
      grid.classList.add('open');
      const box = panel.getBoundingClientRect();
      if (box.top < 72) window.scrollBy({ top: box.top - 80 });
      else if (box.bottom > innerHeight) window.scrollBy({ top: Math.min(box.top - 80, box.bottom - innerHeight + 16) });
      done.focus({ preventScroll: true });
      if (reduceMotion) return panel.classList.add('shown');
      panel.style.clipPath = tileShape(tile, panel);
      // Two frames: the browser must draw the starting shape before it can grow.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        panel.style.clipPath = `inset(0 ${round})`;
        panel.classList.add('shown');
      }));
    });
  }
  grid.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
}

// ---- Account menu: recognizes someone signed in to the web app on this
// site. The app and the site share an origin, so they share the sign-in; the
// SDK version matches the one the web app loads.
const SDK = 'https://www.gstatic.com/firebasejs/12.19.0';

function initials(user) {
  const source = user.displayName || user.email || '';
  return (source.match(/[A-Za-z]/g) || ['?']).slice(0, 2).join('').toUpperCase();
}

function menuItems(user) {
  if (user.isAnonymous) {
    return {
      title: 'Playing as a guest',
      note: 'Create an account to host rooms and save your lists.',
      items: [['Create an account or sign in', '/app/account'], ['Open the app', '/app?from=site']],
    };
  }
  return {
    title: `Signed in as ${user.displayName || user.email || 'you'}`,
    note: user.emailVerified ? 'Verified host' : 'Verify your email to host rooms.',
    items: [['Your account', '/app/account'], ['Open the app', '/app?from=site']],
    signOut: true,
  };
}

async function startAccountMenu() {
  const config = window.wdywFirebaseConfig;
  const root = document.getElementById('account');
  if (!config || !root) return;
  const [{ initializeApp }, { getAuth, onAuthStateChanged, signOut }] = await Promise.all([
    import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-auth.js`)]);
  const auth = getAuth(initializeApp(config));
  const button = document.getElementById('account-button');
  const menu = document.getElementById('account-menu');
  const close = () => { menu.hidden = true; button.setAttribute('aria-expanded', 'false'); };

  button.addEventListener('click', () => {
    const open = menu.hidden;
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('a, button')?.focus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) { close(); button.focus(); }
  });
  document.addEventListener('click', event => { if (!root.contains(event.target)) close(); });

  onAuthStateChanged(auth, user => {
    root.hidden = !user;
    document.getElementById('sign-in').hidden = Boolean(user);
    if (!user) return;
    const view = menuItems(user);
    document.getElementById('account-initials').textContent = user.isAnonymous ? 'G' : initials(user);
    document.getElementById('account-label').textContent = view.title;
    menu.innerHTML = '';
    const title = Object.assign(document.createElement('p'), { textContent: view.title });
    title.style.fontWeight = '800';
    const note = Object.assign(document.createElement('p'), { textContent: view.note, className: 'muted' });
    const list = document.createElement('ul');
    for (const [label, href] of view.items) {
      const item = document.createElement('li');
      item.append(Object.assign(document.createElement('a'), { textContent: label, href }));
      list.append(item);
    }
    if (view.signOut) {
      const item = document.createElement('li');
      const out = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Sign out' });
      out.addEventListener('click', async () => { await signOut(auth); close(); });
      item.append(out);
      list.append(item);
    }
    menu.append(title, note, list);
  });
}

// ---- App warm-up: when a visitor shows they're about to open the app
// (pointer over, focus on or touch of a link into it), the browser starts
// fetching the web app's code and rendering engine, so it opens sooner. Not
// on every page view: most visits never open the app, and that download is
// most of what the site serves. Skipped when the visitor asked to save data.
function warmUpApp() {
  const files = window.wdywAppFiles;
  if (!files || navigator.connection?.saveData) return;
  // The same test the app's loader uses to pick the smaller Chrome engine.
  const chromium = typeof Intl.v8BreakIterator !== 'undefined' && typeof Intl.Segmenter !== 'undefined'
    && typeof ImageDecoder !== 'undefined';
  const engine = chromium ? files.chromiumEngine : files.engine;
  const events = ['pointerover', 'focusin', 'touchstart'];
  const intent = event => {
    if (!event.target.closest?.('a[href^="/app"]')) return;
    for (const type of events) removeEventListener(type, intent, true);
    for (const href of [files.code, `${engine}canvaskit.js`, `${engine}canvaskit.wasm`]) {
      document.head.append(Object.assign(document.createElement('link'), { rel: 'prefetch', href }));
    }
  };
  for (const type of events) addEventListener(type, intent, { capture: true, passive: true });
}

// ---- Hero: the phone steps through real app screens. The dots jump to a
// screen, a sideways swipe or drag on the phone steps back and forward, and
// the button pauses; with reduced motion it only moves when asked. The group
// chat beside it keeps up: each screen brings in its own lines.
function playScreens() {
  const shots = [...document.querySelectorAll('#hero-phone .shot')];
  const dots = [...document.querySelectorAll('.demo-dots button')];
  const pause = document.querySelector('.demo-pause');
  if (!shots.length || !dots.length || !pause) return;
  const lines = [...document.querySelectorAll('.stage .msg')];
  // Without this script every line shows at once, so the chat still reads.
  document.querySelector('.stage')?.classList.add('chat-live');
  let current = 0;
  let timer = null;
  const show = index => {
    current = (index + shots.length) % shots.length;
    shots.forEach((shot, i) => shot.classList.toggle('on', i === current));
    dots.forEach((dot, i) => dot.setAttribute('aria-pressed', String(i === current)));
    for (const line of lines) {
      const step = Number(line.dataset.step);
      line.classList.toggle('shown', step <= current);
      line.classList.toggle('now', step === current);
    }
  };
  const stop = () => {
    clearInterval(timer);
    timer = null;
  };
  const play = () => {
    stop();
    timer = setInterval(() => show(current + 1), 3500);
  };
  const setPaused = paused => {
    pause.setAttribute('aria-pressed', String(paused));
    pause.querySelector('.visually-hidden').textContent = paused ? 'Play the screens' : 'Pause the screens';
    if (paused) stop(); else play();
  };
  dots.forEach((dot, i) => dot.addEventListener('click', () => {
    show(i);
    // Picking a screen means the visitor wants to look at it.
    setPaused(true);
  }));
  pause.addEventListener('click', () => setPaused(pause.getAttribute('aria-pressed') !== 'true'));
  // Swiping the phone like the app: left for the next screen, right for the
  // one before. Mostly-vertical drags are left alone so the page still scrolls.
  const screen = document.querySelector('#hero-phone .screen');
  let from = null;
  screen.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    from = { x: event.clientX, y: event.clientY, id: event.pointerId };
  });
  const release = event => {
    if (!from || event.pointerId !== from.id) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    from = null;
    if (Math.abs(dx) < 30 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    show(current + (dx < 0 ? 1 : -1));
    setPaused(true);
  };
  screen.addEventListener('pointerup', release);
  // A touch that turns into a page scroll is cancelled by the browser.
  screen.addEventListener('pointercancel', () => { from = null; });
  screen.addEventListener('dragstart', event => event.preventDefault());
  show(0);
  setPaused(reduceMotion);
}

leanPhone();
playScreens();
followStory();
openTiles();
warmUpApp();
startAccountMenu().catch(() => {});
