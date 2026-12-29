(async () => {
  const $ = (id) => document.getElementById(id);
  const { Bridge, Console1, Remote, MainPlace, copiesOf, channels, isTransport, STRIPS } = FaderBridge;
  const text = FaderBridgeText;
  const ID = 'io.faderbridge.console1_fader_mk3';
  let t = text.translator(text.detect(navigator.languages));

  const lines = [];
  const log = (line) => {
    if (lines.at(-1) === line) return;
    lines.push(line);
    if (lines.length > 600) lines.shift();
    $('log').value = lines.join('\n');
    $('log').scrollTop = $('log').scrollHeight;
  };
  const status = (line, cls = '') => { if ($('status').textContent !== line) $('status').textContent = line; $('status').className = cls; };
  // Errors also show in the window: the log is folded away.
  let hide;
  const fail = (e) => {
    const line = e.code === 'no_console1' ? t('noConsole1') : t('error', { e: e.message });
    log(line);
    $('message').textContent = line;
    $('message').hidden = false;
    clearTimeout(hide);
    hide = setTimeout(() => { $('message').hidden = true; }, 15000);
  };

  status(t('connecting'));
  let luna;
  try { luna = await Luna.connect(); } catch (e) { status(t('noLuna', { e: e.message }), 'bad'); return; }
  Luna.bindShortcuts(luna);

  // LUNA keeps these across updates of the Add-On, which web storage may not survive.
  const kept = luna.storage.context(ID);
  const defaults = { protocol: 'native', active: true, main: 'end', mainPlace: 'order', transport: 'off', withBuses: true, meters: true, auto: 'off', phase: true, language: '', order: [] };
  const set = { ...defaults };
  try { Object.assign(set, await kept.get('settings')); } catch (e) { fail(e); }
  if (set.mainPlace === 'link') set.mainPlace = 'move';
  const save = (key, value) => { set[key] = value; kept.set('settings', { ...set }).catch(fail); };

  const input = new Luna.MidiInput(luna);
  const output = new Luna.SendMidi(luna);
  const shared = { units: 0, mode: 'volume', bank: 0, main: set.main, withBuses: set.withBuses, meters: set.meters };
  let units = [];               // { device, bridge, stop, cells }
  const console1 = new Console1({ luna, note: (key, v) => log(key === 'phase' ? t('phaseMoved', { ...v, state: v.on ? 'ON' : 'OFF' }) : t(key, v)) });

  const mainPlace = new MainPlace({ console1 });
  const logOpen = () => $('log').closest('details').open;
  // One transport control per channel that carries it: Main and its copies, or the TRANSPORT bus.
  const remotes = new Map();
  const remoteFor = (c) => {
    if (!remotes.has(c.id)) {
      remotes.set(c.id, new Remote({ fail, trace: (line) => { if (logOpen()) log(`${(performance.now() / 1000).toFixed(2)} ${c.name.value}: ${line}`); } }));
    }
    return remotes.get(c.id);
  };
  const stopRemotes = () => { for (const x of remotes.values()) x.stop().catch(fail); remotes.clear(); };
  const transportBus = new Remote();
  const transportChannels = (s) => (set.transport === 'off' ? [] : set.transport === 'bus' ? [transportBus.bus(s)].filter(Boolean)
    : [s.master, ...(set.protocol === 'native' ? copiesOf(s) : [])].filter(Boolean));

  $('log').closest('details').ontoggle = () => {
    if (!logOpen()) return;
    for (const x of remotes.values()) x.traced = {};
    log(`Fader Bridge 1.1.3, ${set.protocol}, transport: ${set.transport}, main: ${set.mainPlace}`);
  };

  // ---- Fader units: every Console 1 Fader port, or Softube's own when there is none ----
  const ports = () => {
    const all = luna.midiDevices.items.filter((d) => d.inputPort && d.outputPort && d.name.value);
    const found = all.filter((d) => /console 1 fader.*daw/i.test(d.name.value));
    const list = found.length ? found : all.filter((d) => /softube osd daw/i.test(d.name.value)).slice(0, 1);
    const rank = (d) => { const i = set.order.indexOf(d.name.value); return i < 0 ? 99 : i; };
    return list.sort((a, b) => rank(a) - rank(b) || a.name.value.localeCompare(b.name.value)).slice(0, 4);
  };
  const hex = (b) => b.toString(16).padStart(2, '0').toUpperCase();

  function choose() {
    const list = set.protocol === 'mcu' && set.active ? ports() : [];
    const key = (l) => l.map((d) => d.inputPort.path).join();
    if (key(list) === key(units.map((u) => u.device))) return;
    for (const u of units) { u.stop(); u.bridge.endAll(); }
    shared.units = list.length;
    $('units').replaceChildren();
    units = list.map((device, unit) => {
      const bridge = new Bridge({
        luna, shared, unit, fail,
        send: (...b) => output.sendMidiToOutput(device, ...b),
        sysex: (b) => output.sendSysExToOutput(device, b),
      });
      const stop = input.listen(device, (m) => {
        if (logOpen()) log(`${unit + 1}: ${m.type} ${hex(m.status)} ${hex(m.data1)} ${hex(m.data2)}`);
        bridge.onMessage(m);
      });
      return { device, bridge, stop, cells: makeCells() };
    });
    drawOrder();
  }

  function makeCells() {
    const row = document.createElement('div');
    row.className = 'unit';
    $('units').append(row);
    return Array.from({ length: STRIPS }, () => {
      const el = document.createElement('div');
      el.className = 's';
      el.innerHTML = '<div class="n"></div><div class="bar"><span class="pos"><i></i></span><span class="lvl"><i></i></span></div><div class="v"></div><div class="v p"></div><div class="f"><span class="m"></span> <span class="o"></span></div>';
      row.append(el);
      return el;
    });
  }

  function drawOrder() {
    $('order').hidden = units.length < 2;
    $('order').replaceChildren(t('units'), ...units.map((u, i) => {
      const b = document.createElement('button');
      b.textContent = `${i ? '◀ ' : ''}${i + 1}: ${u.device.name.value.replace(/^.*DAW\s*/i, '') || u.device.name.value}`;
      b.disabled = i === 0;
      b.title = t('swap');
      b.onclick = () => {
        const names = units.map((x) => x.device.name.value);
        [names[i - 1], names[i]] = [names[i], names[i - 1]];
        save('order', names);
        choose();
      };
      return b;
    }));
  }

  function draw() {
    for (const { bridge, cells } of units) {
      bridge.view.forEach((r, i) => {
        const q = (s) => cells[i].querySelector(s);
        cells[i].classList.toggle('sel', r.selected);
        cells[i].style.setProperty('--c', !r.empty && typeof r.color === 'number' ? `#${(r.color & 0xffffff).toString(16).padStart(6, '0')}` : '#3a3d45');
        q('.n').textContent = r.name || '–';
        q('.n').title = r.name;
        q('.pos i').style.transform = `scaleY(${r.value})`;
        q('.lvl i').style.transform = `scaleY(${Math.min(1, r.meter)})`;
        q('.v').textContent = r.empty ? '' : r.idle ? '–' : r.text;
        q('.p').textContent = r.panText ?? '';
        q('.m').textContent = r.mute ? 'M' : '';
        q('.o').textContent = r.solo ? 'S' : '';
      });
    }
    const from = t('from', { n: shared.bank + 1 });
    if ($('from').textContent !== from) $('from').textContent = from;
    if (document.activeElement !== $('modesel')) $('modesel').value = shared.mode;
  }

  // ---- Console 1 mode ----
  const mixChannels = (s) => channels(s, set.withBuses);
  let inserting = false;
  async function insert(only) {
    if (inserting) return;
    inserting = true;
    $('insert').disabled = true;
    try {
      const s = await luna.session();
      const r = await console1.insert(s, only ?? [...mixChannels(s), ...(set.mainPlace !== 'off' && s.master ? [s.master] : [])]);
      log(t('inserted', r));
      if (r.full.length) log(t('full', { names: r.full.join(', ') }));
    } catch (e) { fail(e); }
    inserting = false;
    $('insert').disabled = false;
  }
  let known, knownIn, phaseBusy = false;
  function autoInsert(s) {
    if (set.auto === 'off') { knownIn = undefined; return; }
    if (inserting || (s.transport.playing.value && s.transport.recordEnabled.value)) return;   // never while recording
    const now = mixChannels(s);
    const first = knownIn !== s;
    const fresh = first ? [] : now.filter((c) => !known.has(c.id));
    known = new Set(now.map((c) => c.id));
    knownIn = s;
    if (first && set.auto === 'all') insert();
    else if (fresh.length) insert(fresh);
  }

  // Keep Main on the last fader of the first page as tracks come and go.
  let placing = false;
  async function placeMain(s) {
    if (placing || inserting || s.transport.playing.value) return;
    const every = set.mainPlace === 'every';
    if (!every && set.mainPlace !== 'move' && !copiesOf(s).length) return;
    placing = true;
    try {
      const faders = 10 * Math.max(1, ports().length);
      const made = await mainPlace.fit(s, faders, every);
      if (made.length) await insert(made);
      if (every || set.mainPlace === 'move') await mainPlace.place(s, faders);
      const gone = [...remotes.keys()].filter((id) => !s.buses.byId(id));
      for (const id of gone) { remotes.get(id).release?.(); remotes.delete(id); }
    } catch (e) { fail(e); }
    placing = false;
  }

  // ---- The window ----
  function labels() {
    const lang = set.language || text.detect(navigator.languages);
    t = text.translator(lang);
    document.documentElement.lang = lang;
    document.querySelectorAll('[data-t]').forEach((e) => { e.textContent = t(e.dataset.t); });
    $('language').replaceChildren(new Option(t('system'), ''), ...Object.entries(text.NAMES).map(([k, n]) => new Option(n, k)));
    $('language').value = set.language;
    $('modesel').replaceChildren(...['volume', 'pan', 'send1', 'send2', 'send3', 'send4', 'send5']
      .map((k) => new Option(k.startsWith('send') ? `Send ${k.slice(4)}` : t(k), k)));
    $('modesel').value = shared.mode;
    $('log').setAttribute('aria-label', t('log'));
    drawOrder();
    layout();
  }
  function layout() {
    $('mcu').hidden = set.protocol !== 'mcu';
    $('native').hidden = set.protocol !== 'native';
    $('hint').textContent = t(set.protocol === 'mcu' ? 'hintMcu' : 'hintNative');
  }
  const check = (id, key, then = () => {}) => { $(id).checked = set[key]; $(id).onchange = () => { save(key, $(id).checked); then(); }; };
  const pick = (id, key, then = () => {}) => { $(id).value = set[key]; $(id).onchange = () => { save(key, $(id).value); then(); }; };
  const each = (f) => units.forEach((u) => f(u.bridge));
  labels();
  pick('protocol', 'protocol', () => { layout(); choose(); console1.stop(); });
  pick('language', 'language', labels);
  pick('auto', 'auto', () => { knownIn = undefined; });
  pick('main', 'main', () => { each((b) => b.endAll()); shared.main = set.main; each((b) => b.resend()); });
  check('active', 'active', () => { choose(); if (!set.active) { console1.stop(); stopRemotes(); } });
  check('buses', 'withBuses', () => { shared.withBuses = set.withBuses; });
  check('meters', 'meters', () => { shared.meters = set.meters; });
  const everyHint = () => { $('everyHint').hidden = set.mainPlace !== 'every'; };
  pick('mainPlace', 'mainPlace', () => { mainPlace.tried = undefined; everyHint(); });
  everyHint();
  check('phase', 'phase', () => console1.stop());
  $('modesel').onchange = () => { each((b) => { b.endAll(); b.held.clear(); }); shared.mode = $('modesel').value; };
  $('prev').onclick = () => units[0]?.bridge.command('bankLeft').catch(fail);
  $('next').onclick = () => units[0]?.bridge.command('bankRight').catch(fail);
  $('insert').onclick = () => insert();
  const makeBus = async () => {
    if (set.transport !== 'bus') return;
    try {
      const bus = await transportBus.create(await luna.session());
      if (set.protocol === 'native') await insert([bus]);
    } catch (e) { fail(e); }
  };
  pick('transport', 'transport', () => { $('transportHint').hidden = set.transport === 'off'; stopRemotes(); makeBus(); });
  $('transportHint').hidden = set.transport === 'off';

  $('copy').onclick = async () => {
    $('log').focus();
    $('log').select();
    try { await navigator.clipboard.writeText($('log').value); } catch { document.execCommand('copy'); }
  };

  await luna.midiDevices.watch().ready;
  luna.midiDevices.onChange(choose);
  choose();

  let failing = '', turn = 0;
  setInterval(async () => {
    if (luna.status.value !== 'connected') { status(t('lost'), 'bad'); each((b) => b.resend()); return; }
    if (!set.active) { status(t('off')); return; }
    try {
      const s = await luna.session();
      for (const c of transportChannels(s)) remoteFor(c).tick(s, c, Luna.TICKS_PER_BEAT).catch((e) => { if (!c.disposed) fail(e); });
      if (set.protocol === 'native') {
        if (turn++ % 25 === 0) { autoInsert(s); placeMain(s); }
        if (set.mainPlace === 'every' && !placing) mainPlace.link(s, set.transport !== 'main').catch(fail);
        if (set.phase && !phaseBusy && !inserting) {
          phaseBusy = true;
          const list = mixChannels(s).filter((c) => !isTransport(s, c));
          console1.movePhase(s, list).catch(fail).finally(() => { phaseBusy = false; });
        }
        status(t('runNative'), 'ok');
      } else if (!units.length) {
        status(t('noFader'), 'bad');
      } else {
        await Promise.all(units.map((u) => u.bridge.tick()));
        draw();
        status(t('runMcu', { n: units.length }), 'ok');
      }
      failing = '';
    } catch (e) {
      status(e.code === 'no_session' ? t('noSession') : t('error', { e: e.message }), 'bad');
      if (e.code !== 'no_session' && failing !== e.message) { failing = e.message; fail(e); }
    }
  }, 40);
})();
