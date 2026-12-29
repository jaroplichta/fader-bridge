// Fader Bridge: connects a Softube Console 1 Fader Mk III to LUNA. No DOM here, so it can be tested.
//   Bridge   Generic MCU mode: one instance per Fader unit, 8 faders each, no plug-in needed.
//   Console1 Console 1 mode: Softube's plug-in does the mixing; this inserts it and moves its
//            phase switch to LUNA's own.
//   Remote   Both modes: solo, mute and pan of Main Out (or of a bus named TRANSPORT) drive the transport.
(() => {
  const FADER_MAX = 16383;
  const IDLE_MS = 350;         // a move ends this long after the last message if no touch is reported
  const STRIPS = 8;            // MCU has eight strips a unit
  const TOUCH_STUCK_MS = 15000;
  const SETTLE_MS = 300;       // after a motor move, reports of that same move are not the user's hand
  const PAN_SHOW_MS = 1500;    // how long a changed pan replaces the level on the display
  const SAME = 0.004;          // closer than this (about 0.1 dB) the motor is already in place
  const DEFAULT_KEYS = {
    pan: 0x2a, volume: 0x32,
    send1: 0x28, send2: 0x29, send3: 0x2b, send4: 0x2c, send5: 0x2d,
    bankLeft: 0x2e, bankRight: 0x2f, stepLeft: 0x30, stepRight: 0x31,
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const to14 = (n) => Math.round(clamp(n, 0, 1) * FADER_MAX);
  const from14 = (lsb, msb) => clamp(((msb << 7) | lsb) / FADER_MAX, 0, 1);
  const ascii = (text, width) => String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '').slice(0, width).padEnd(width);

  const TRANSPORT = 'TRANSPORT';
  const isTransport = (session, c) => c?.name.value === TRANSPORT && !!session.buses.byId(c.id);

  // Main again on the last fader of the other pages: silent buses named MAIN p2, MAIN p3, ...
  const pageOf = (c) => Number(/^MAIN p(\d+)$/.exec(c?.name.value ?? '')?.[1] ?? 0);
  const copiesOf = (session) => session.buses.items.filter((b) => pageOf(b) > 1 && b.id !== session.master?.id)
    .sort((a, b) => pageOf(a) - pageOf(b));

  // MCU knob ring: 1-11 steps, mode 1 draws from the centre, mode 2 from the left.
  const ring = (v, fromCentre) => ((fromCentre ? 1 : 2) << 4) | (1 + Math.round(clamp(v, 0, 1) * 10));

  // Tracks and buses in LUNA's order, without the master.
  function channels(session, withBuses) {
    const visible = new Set(session.visibleTracks.map((t) => t.id));
    const copies = new Set(copiesOf(session).map((b) => b.id));
    return session.channelsInOrder.filter((c) => !copies.has(c.id)).filter((c) => visible.has(c.id)
      || (withBuses && session.buses.byId(c.id) && ['aux', 'bus', 'audio'].includes(c.busType.value))
      || isTransport(session, c));
  }

  // Softube's Console 1. AU loads too, but gives the Fader no control of LUNA's mixer.
  const isConsole1 = (p) => /^console 1$/i.test((p.name.value ?? '').trim()) && p.installed.value !== false;
  const findConsole1 = (plugins) => plugins.items.filter(isConsole1)
    .find((p) => p.sdkType.value === 'vst3' || /\.vst3\./i.test(p.id));

  // Which channels still need the plug-in, each with the slot after its last insert.
  async function plan(list, pluginIds, pluginId) {
    const inserts = [], full = [];
    let already = 0;
    for (const c of list) {
      if (['midi_matrix', 'video', 'click', 'count_in'].includes(c.trackType?.value)) continue;
      await c.effects.load();
      const slots = c.effectSlots;
      if (slots.some((e) => pluginIds.includes(e.pluginId.value))) { already++; continue; }
      const last = slots.findLastIndex((e) => !e.isEmpty);
      const slot = slots[last + 1];
      if (slot) inserts.push({ channel: c, pluginId, slot: slot.id });
      else full.push(c.name.value);
    }
    return { inserts, full, already };
  }

  class Bridge {
    // `shared` is one object for all units: { units, mode, bank, main, withBuses, meters }.
    constructor({ luna, send, sysex, shared, unit = 0, fail = () => {}, now = () => Date.now() }) {
      Object.assign(this, { luna, send, sysex, shared, unit, fail, now });
      this.sent = new Map();    // last value sent per fader, light and display line
      this.moves = new Map();   // fader index -> the gesture in progress
      this.turns = new Map();   // knob index -> the pan gesture in progress
      this.held = new Map();    // fader index -> where the hand left it
      this.panSeen = new Map(); // strip index -> { id, pan, until }
      this.motor = new Map();   // fader index -> when the motor was last sent somewhere
      this.stereoWidth = new WeakMap();
      this.loading = new WeakMap();
      this.painting = false;
      this.session = undefined;
      this.view = [];
    }

    resend() { this.sent.clear(); this.held.clear(); }
    get mode() { return this.shared.mode; }
    set mode(v) { this.shared.mode = v; }
    get bank() { return this.shared.bank; }
    set bank(v) { this.shared.bank = v; }
    // Tracks one page shows across all units.
    get size() { return this.shared.units * STRIPS - (this.shared.main === 'fixed' ? 1 : 0); }

    async refresh() {
      const session = await this.luna.session();
      if (session !== this.session) {
        this.endAll();
        this.session = session;
        this.bank = 0;
        this.resend();
      }
      this.list = channels(session, this.shared.withBuses);
      if (this.shared.main === 'end' && session.master) this.list.push(session.master);
      this.bank = clamp(this.bank, 0, Math.max(0, this.list.length - 1));
      return session;
    }

    async channel(index) {
      const session = this.session ?? await this.refresh();
      const c = this.shared.main === 'fixed' && this.unit === this.shared.units - 1 && index === STRIPS - 1
        ? session.master : this.list[this.bank + this.unit * STRIPS + index];
      if (c) await this.once(c, () => c.loadStrip());
      return c;
    }

    once(node, load) {
      let p = this.loading.get(node);
      if (!p) {
        p = load().catch((e) => { this.loading.delete(node); throw e; });
        this.loading.set(node, p);
      }
      return p;
    }

    // What the fader of one channel controls now: { get, set, begin, end, text }, or undefined.
    async target(index, c) {
      if (!c) return undefined;
      const mode = c.isMaster ? 'volume' : this.mode;
      if (mode === 'pan') return this.panTarget(c);
      let control = c.gain;
      if (mode.startsWith('send')) {
        await this.once(c.outputs, () => c.outputs.load());
        const out = c.outputs.byId(`send_${Number(mode.slice(4)) - 1}`);
        if (!out) return undefined;
        await this.once(out, () => Promise.all([out.controls.load(), out.loadDestinations()]));
        if (!out.destinations.value?.length) return undefined;
        control = out.gain;
      }
      return {
        control,
        get: () => control.normalized.value,
        set: (v) => control.normalized.set(v),
        begin: () => control.begin(),
        end: () => control.end(),
        text: () => control.display.value ?? '',
      };
    }

    // Stereo has two pans. Move their centre and keep the width, narrowing only near the edges.
    panTarget(c) {
      const pans = c.main.pans;
      const values = () => pans.map((p) => p.normalized.value ?? 0.5);
      const get = () => values().reduce((a, b) => a + b, 0) / pans.length;
      const set = async (v) => {
        if (pans.length === 1) return pans[0].normalized.set(v);
        const [l, r] = values();
        const kept = this.stereoWidth.get(pans[0]);
        const half = kept && Math.abs(kept.l - l) < 1e-3 && Math.abs(kept.r - r) < 1e-3 ? kept.half : (r - l) / 2;
        const h = Math.sign(half) * Math.min(Math.abs(half), v, 1 - v);
        this.stereoWidth.set(pans[0], { l: v - h, r: v + h, half });
        await Promise.all([pans[0].normalized.set(v - h), pans[1].normalized.set(v + h)]);
      };
      return {
        control: pans[0], get, set,
        begin: () => pans.forEach((p) => p.begin()),
        end: () => pans.forEach((p) => p.end()),
        text: () => {
          const x = Math.round((get() - 0.5) * 200);
          return x === 0 ? 'C' : x < 0 ? `L${-x}` : `R${x}`;
        },
      };
    }

    // ---- From the Fader ----

    onMessage(m) {
      const type = m.status & 0xf0;
      const ch = m.status & 0x0f;
      if (type === 0xe0) {
        if (ch < STRIPS) this.faderMoved(ch, from14(m.data1, m.data2));
        return undefined;
      }
      if (m.status === 0xb0 && m.data1 >= 0x10 && m.data1 <= 0x17) {
        const steps = (m.data2 & 0x3f) * (m.data2 & 0x40 ? -1 : 1);
        return this.turn(m.data1 - 0x10, steps * 0.01).catch((e) => this.fail(e));
      }
      if (type !== 0x90 && type !== 0x80) return undefined;
      const on = type === 0x90 && m.data2 > 0;
      const n = m.data1;
      if (n >= 0x68 && n <= 0x70) { this.touched(n - 0x68, on); return undefined; }
      if (!on) return undefined;
      return this.button(n).catch((e) => this.fail(e));
    }

    move(index) {
      let g = this.moves.get(index);
      if (!g) {
        g = { touching: false, last: this.now(), pending: undefined, target: undefined, busy: false, ended: false };
        // Fixed at the start, so changing bank or mode mid-move cannot send it to another track.
        g.ready = this.channel(index).then((c) => this.target(index, c)).then((t) => { g.target = t; });
        g.ready.catch((e) => this.fail(e));
        this.moves.set(index, g);
      }
      return g;
    }

    touched(index, on) {
      if (on) { const g = this.move(index); g.touching = true; g.last = this.now(); return; }
      const g = this.moves.get(index);
      if (g) { g.touching = false; g.last = this.now() - IDLE_MS + 60; }
    }

    faderMoved(index, value) {
      if (!this.moves.has(index) && this.now() - (this.motor.get(index) ?? -Infinity) < SETTLE_MS) return;
      const g = this.move(index);
      g.last = this.now();
      g.pending = value;
      this.flush(index, g);
    }

    // One write at a time, always the newest position.
    async flush(index, g) {
      if (g.busy) return;
      g.busy = true;
      try {
        await g.ready;
        while (g.pending !== undefined && g.target) {
          const v = g.pending;
          g.pending = undefined;
          this.held.set(index, v);
          if (!g.begun) { g.begun = true; g.target.begin(); }
          await g.target.set(v);
        }
        g.pending = undefined;
      } catch (e) {
        this.fail(e);
      } finally {
        g.busy = false;
      }
    }

    finish(index, g) {
      this.moves.delete(index);
      if (g.begun) g.target.end();
    }

    async turn(index, by) {
      let g = this.turns.get(index);
      if (!g) {
        g = { last: this.now(), sum: 0 };
        g.ready = this.channel(index).then((c) => { if (c && !c.isMaster) { g.target = this.panTarget(c); g.target.begin(); } });
        this.turns.set(index, g);
      }
      g.last = this.now();
      g.sum += by;
      await g.ready;
      const d = g.sum;
      g.sum = 0;
      if (d && g.target) await g.target.set(clamp(g.target.get() + d, 0, 1));
    }

    endAll() {
      for (const [i, g] of [...this.moves]) this.finish(i, g);
      for (const [i, g] of [...this.turns]) { this.turns.delete(i); g.target?.end(); }
    }

    async button(n) {
      const key = Object.keys(DEFAULT_KEYS).find((k) => DEFAULT_KEYS[k] === n);
      if (key) return this.command(key);
      if (n > 0x27) return undefined;
      const c = await this.channel(n & 7);
      if (!c) return undefined;
      if (n < 0x08) return c.recordEnabled ? c.recordEnabled.set(!c.recordEnabled.value) : undefined;
      if (n < 0x10) return c.solo.toggle();
      if (n < 0x18) return c.mute.toggle();
      if (n < 0x20) return this.select(c);
      return c.isMaster ? undefined : Promise.all(c.main.pans.map((p) => p.resetToDefault()));   // knob press: pan centre
    }

    async select(c) {
      const s = this.session;
      if (s.tracks.byId(c.id)) await s.selectTimeline({ tracks: [c] });
      else await s.context.select({ trackUids: [c.id] });
      await s.context.lastSelectedTrack.set(c.id);
    }

    async command(key) {
      if (!this.list) await this.refresh();
      const last = Math.max(0, this.list.length - 1);
      const steps = { bankLeft: -this.size, bankRight: this.size, stepLeft: -1, stepRight: 1 };
      if (key in steps) {
        const next = this.bank + steps[key];
        if (key === 'bankRight' && next > last) return;
        this.bank = clamp(next, 0, last);
      } else if (key === 'volume') {
        this.mode = this.mode === 'volume' ? 'pan' : 'volume';   // Param is MCU's Flip
      } else {
        this.mode = this.mode === key ? 'volume' : key;   // the same button again: back to volume
      }
      this.held.clear();
    }

    // ---- To the Fader ----

    async put(key, value, write) {
      if (this.sent.get(key) === value) return;
      await write();
      this.sent.set(key, value);
    }

    light(note, on) {
      return this.put(`led${note}`, on, () => this.send(0x90, note, on ? 0x7f : 0));
    }

    // MCU level: channel pressure, strip in the high nibble, 0-12 in the low one, 14 and 15 set and
    // clear the clip light. Units let it fall by themselves, so it is repeated while there is signal.
    async sendMeters(view) {
      if (!this.shared.meters || this.metering || this.now() - (this.metersAt ?? -Infinity) < 60) return;
      this.metering = true;
      this.metersAt = this.now();
      try {
        await Promise.all(view.map(async (r, i) => {
          const level = Math.round(clamp(r.meter, 0, 1) * 12);
          if (level > 0 || this.sent.get(`meter${i}`) > 0) await this.send(0xd0, (i << 4) | level, 0);
          this.sent.set(`meter${i}`, level);
          if (r.clip !== (this.sent.get(`clip${i}`) ?? false)) {
            this.sent.set(`clip${i}`, r.clip);
            await this.send(0xd0, (i << 4) | (r.clip ? 14 : 15), 0);
          }
        }));
      } catch (e) {
        this.fail(e);
      } finally {
        this.metering = false;
      }
    }

    async tick() {
      if (this.painting) return;
      this.painting = true;
      try {
        await this.refresh();
        for (const [i, g] of [...this.moves]) {
          const idle = this.now() - g.last;
          if (!g.busy && (g.touching ? idle > TOUCH_STUCK_MS : idle > IDLE_MS)) this.finish(i, g);
        }
        for (const [i, g] of [...this.turns]) {
          if (this.now() - g.last > IDLE_MS) { this.turns.delete(i); g.target?.end(); }
        }
        const focused = this.session.focusedChannel.value?.id;
        const view = [];
        for (let i = 0; i < STRIPS; i++) {
          const c = await this.channel(i);
          const t = await this.target(i, c);
          const value = t?.get() ?? 0;
          const row = {
            name: c ? c.name.value ?? '' : '', text: t?.text() ?? '', value, empty: !c, idle: !t,
            meter: c?.meter.max ?? 0, clip: !!c?.meter.clip.value?.some((x) => x), mute: !!c?.mute.on, solo: !!c?.solo.on, rec: !!c?.recordEnabled?.value, selected: !!c && c.id === focused, color: c?.color.value, pan: c && !c.isMaster ? this.panTarget(c).get() : undefined,
          };
          view.push(row);
          const panText = row.pan === undefined ? '' : `Pan${this.panTarget(c).text()}`;
          row.panText = panText.slice(3);
          const was = this.panSeen.get(i);
          const changed = was?.id === c?.id && panText !== '' && was.panText !== panText;
          this.panSeen.set(i, { id: c?.id, panText, until: changed ? this.now() + PAN_SHOW_MS : was?.id === c?.id ? was?.until ?? 0 : 0 });
          const showPan = panText && (this.mode === 'pan' || this.panSeen.get(i).until > this.now());
          row.display = row.empty ? '' : showPan ? panText : row.idle ? '-' : row.text;
          if (!this.moves.has(i)) {
            const p = to14(value);
            // Where the hand left it is where it belongs: sending it again only makes the motor twitch.
            if (this.held.has(i) && Math.abs(this.held.get(i) - value) < SAME) this.sent.set(`fader${i}`, p);
            else {
              this.held.delete(i);
              await this.put(`fader${i}`, p, () => { 
                this.motor.set(i, this.now());
                return this.send(0xe0 | i, p & 0x7f, p >> 7);
              });
            }
          }
          const dial = row.pan === undefined ? 0 : this.mode === 'pan' ? ring(c.gain.normalized.value ?? 0, false) : ring(row.pan, true);
          await this.put(`ring${i}`, dial, () => this.send(0xb0, 0x30 + i, dial));
          await this.light(i, row.rec);
          await this.light(0x08 + i, row.solo);
          await this.light(0x10 + i, row.mute);
          await this.light(0x18 + i, row.selected);
        }
        this.view = view;
        this.sendMeters(view);
        for (const [k, n] of Object.entries(DEFAULT_KEYS)) {
          if (!/Left|Right/.test(k)) await this.light(n, k === 'volume' ? this.mode === 'pan' : this.mode === k);
        }
        const lines = [view.map((r) => ascii(r.name, 7)).join(''),
          view.map((r) => ascii(r.display, 7)).join('')];
        for (let l = 0; l < 2; l++) {
          if (this.noDisplay) break;
          await this.put(`lcd${l}`, lines[l], () => this.sysex([0xf0, 0x00, 0x00, 0x66, 0x14, 0x12, l * 56,
            ...Array.from(lines[l], (ch) => ch.charCodeAt(0)), 0xf7]))
            .catch((e) => { this.noDisplay = true; this.fail(e); });
        }
      } finally {
        this.painting = false;
      }
    }
  }

  // Console 1 mode: the plug-in on every channel.
  class Console1 {
    constructor({ luna, note = () => {} }) {
      Object.assign(this, { luna, note });
      this.phase = new Map();   // channel id -> { slot, control, on }
    }

    async plugin() {
      const { plugins } = this.luna;
      if (!plugins.items.length) await plugins.load();
      if (!findConsole1(plugins)) await plugins.reload();   // installed since LUNA's list was read
      this.ids = plugins.items.filter(isConsole1).map((p) => p.id);
      const plugin = findConsole1(plugins);
      if (!plugin) throw Object.assign(new Error('Console 1 VST3 not found'), { code: 'no_console1' });
      return plugin;
    }

    // Insert it where it is missing, as one undo step.
    async insert(session, list) {
      const plugin = await this.plugin();
      const { inserts, full, already } = await plan(list, this.ids, plugin.id);
      if (inserts.length) await session.insertPlugins(inserts, { name: 'Console 1' });
      return { added: inserts.length, already, full };
    }

    slotOf(c) { return c.effectSlots.find((e) => this.ids.includes(e.pluginId.value)); }

    // Shift + Solo switches the plug-in's phase. When that is seen going on, put it back and switch
    // LUNA's own polarity instead. A phase already on when first seen is somebody's setting: it stays.
    async movePhase(session, list) {
      if (!this.ids) await this.plugin();
      for (const c of list) {
        if (this.phase.get(c.id)?.busy) continue;
        await once(this, c, () => c.effects.load());
        const slot = this.slotOf(c);
        let p = this.phase.get(c.id);
        if (p && p.slot !== slot) { p.release?.(); this.phase.delete(c.id); p = undefined; }
        if (!slot) continue;
        if (!p) {
          if (this.phaseId === undefined) {
            await slot.controls.load();
            if (!slot.params.length) continue;             // still loading
            const found = slot.params.find((x) => /phase|polarity/i.test(`${x.name.value} ${x.id}`));
            this.phaseId = found?.id ?? null;
            if (!found) this.note('noPhase', { names: slot.params.map((x) => x.name.value).join(', ') });
          }
          if (this.phaseId === null) return;
          const control = slot.controls.get(this.phaseId);
          const watch = control.watch();
          await watch.ready;
          if (typeof control.normalized.value !== 'number') { watch.release(); continue; }
          this.phase.set(c.id, { slot, control, release: watch.release, on: control.normalized.value >= 0.5 });
          continue;
        }
        const on = p.control.normalized.value >= 0.5;
        if (on && !p.on) {
          p.busy = true;
          try {
            await once(this, c.controls, () => c.controls.load());
            const flips = c.controls.items.filter((x) => /^input_trim_invert_/.test(x.id));
            if (flips.length) {
              const to = !flips[0].on;
              await Promise.all(flips.map((x) => x.real.set(to)));
              await p.control.normalized.set(0);
              this.note('phase', { track: c.name.value, on: to });
            } else {
              p.on = true;
              this.note('noLunaPhase', { track: c.name.value });
            }
          } finally { p.busy = false; }
        } else p.on = on;
      }
    }

    stop() { for (const p of this.phase.values()) p.release?.(); this.phase.clear(); }
  }

  function once(owner, node, load) {
    owner.loading ??= new WeakMap();
    let p = owner.loading.get(node);
    if (!p) { p = load().catch((e) => { owner.loading.delete(node); throw e; }); owner.loading.set(node, p); }
    return p;
  }

  // Mute = start and stop, pan = move the playhead, on one channel: Main Out, or a silent bus named
  // TRANSPORT. The Fader's own Solo, Mute and Pan (right-hand column) act on the selected channel, so
  // with that channel selected they are the transport key and the jog wheel. Console 1 passes no solo
  // on for Main, so mute does both; where a solo does arrive (the bus), it starts.
  const JOG_BEATS = 64;        // beats for the pan's whole travel
  const JOG_IDLE_MS = 250;
  const JOG_JUMP = 0.1;        // a step this big right after the pan was put back is not a turn
  const HOLD_MIN = 6;          // beats a second while the knob is held at its end
  const HOLD_MAX = 32;
  const HOLD_LIMIT_MS = 30000;
  const PRESS_MS = 700;        // Console 1 repeats a mute it was just denied: one press, not two
  const PLAYING_SEEK_MS = 120;

  class Remote {
    constructor({ now = () => Date.now(), fail = () => {}, trace } = {}) {
      Object.assign(this, { now, fail, trace });
      this.solos = new Set();
      this.traced = {};
    }

    bus(session) { return session.buses.items.find((b) => isTransport(session, b)); }

    async create(session) {
      const bus = this.bus(session);
      if (bus) return bus;
      try { return await session.newBus({ name: TRANSPORT, stemFormat: 'mono' }); }
      catch { return this.bus(session) ?? session.newBus({ name: TRANSPORT }); }
    }

    // One line whenever something on the channel changes.
    note(c) {
      if (!this.trace) return;
      const now = {
        mute: c.mute.on, solo: c.solo.on, pan: c.main.pans.map((p) => (p.normalized.value ?? 0).toFixed(3)).join('/'),
        touch: c.main.pans.map((p) => p.touchCount.value ?? '-').join('/'), play: this.transport?.playing.value,
      };
      const changed = Object.keys(now).filter((k) => now[k] !== this.traced[k]);
      if (changed.length) this.trace(changed.map((k) => `${k}=${now[k]}`).join(' '));
      this.traced = now;
    }

    async tick(session, c, beat) {
      if (!c) return;
      if (this.on === c) this.jog();
      if (this.busy) return;
      this.busy = true;
      try {
        await once(this, c, () => c.loadStrip());
        const { transport } = session;
        if (this.on !== c) {                       // what is set when this starts is not a press
          this.start(c, transport, beat);
          this.wasMuted = c.mute.on;
          if (c.solo.on) await c.solo.real.set(false);
        }
        this.note(c);
        if (c.solo.on) {
          await c.solo.real.set(false);
          // In LUNA's exclusive solo mode the press cleared the other solos: bring them back.
          for (const x of session.channelsInOrder) if (this.solos.has(x.id) && !x.solo.on) await x.solo.real.set(true);
          if (!transport.playing.value) await transport.play();
        } else {
          this.solos = new Set(session.channelsInOrder.filter((x) => x.solo?.on).map((x) => x.id));
        }
        if (!c.mute.on) this.wasMuted = false;
        else if (!this.wasMuted) {
          const press = this.now() - (this.pressedAt ?? -Infinity) > PRESS_MS;
          if (press) this.pressedAt = this.now();
          const stop = press && transport.playing.value;
          if (stop) await transport.stop();        // first, so that no sound comes back in between
          else if (!press) this.echoed = true;
          await c.mute.real.set(false);
          if (press && !stop) {
            // Main is heard: a repeated mute after the start would be a gap in the music. So wait for
            // it (about half a second) and start then. On a silent bus nobody hears it: start now.
            if (c.isMaster) { this.echoed = false; this.starting = this.now(); }
            else await transport.play();
          }
        }
        if (this.starting !== undefined) {
          if (transport.playing.value) this.starting = undefined;          // started some other way
          else if (!c.mute.on && (this.echoed || this.now() - this.starting > PRESS_MS)) {
            this.starting = undefined;
            await transport.play();
          }
        }
      } finally { this.busy = false; }
    }

    start(c, transport, beat) {
      this.release?.();
      this.on = c;
      this.transport = transport;
      this.beat = beat;
      const pans = c.main.pans;
      // Main's pan is part of the mix: it goes back to exactly where it was.
      this.home = pans.map((p) => (c.name.value === TRANSPORT ? 0.5 : p.normalized.value ?? 0.5));
      this.middle = this.home.reduce((a, b) => a + b, 0) / pans.length;
      this.pan = this.at();
      this.movedAt = this.now();
      this.homeAt = -Infinity;
      this.starting = undefined;
      this.turns = [];
      this.holding = undefined;
      this.target = undefined;
      // On every push rather than every tick: the playhead follows the hand.
      const stops = pans.map((p) => p.normalized.onChange(() => this.jog()));
      // Console 1 repeats a mute about half a second later. Undo it at once, or it is a gap in the sound.
      stops.push(c.mute.real.onChange(() => {
        if (c.mute.on && !this.wasMuted && !this.busy && this.now() - (this.pressedAt ?? -Infinity) <= PRESS_MS) {
          this.echoed = true;
          c.mute.real.set(false).catch(this.fail);
        }
      }));
      this.release = () => stops.forEach((stop) => stop());
    }

    at() {
      const pans = this.on.main.pans;
      return pans.reduce((a, p) => a + (p.normalized.value ?? 0.5), 0) / pans.length;
    }

    // -1 or 1 when the knob has run to its end, else 0.
    end() {
      const at = this.at() - this.middle;
      const out = this.on.main.pans.some((p, i) => {
        const v = p.normalized.value ?? 0.5;
        return Math.abs(v - this.home[i]) > 0.01 && (v >= 0.995 || v <= 0.005);
      });
      return out ? Math.sign(at) : 0;
    }

    // Console 1 takes no new pan while a finger is on the knob, so the pan goes back to the middle
    // when the hand leaves. Until then it can run to its end: held there, the playhead keeps going,
    // at about the speed it was turned.
    jog() {
      if (!this.on || this.on.disposed) return;
      const now = this.now();
      const at = this.at();
      let by = at - this.pan;
      this.pan = at;
      if (Math.abs(by) >= JOG_JUMP && now - this.homeAt < 500) by = 0;
      if (Math.abs(by) > 1e-4) {
        this.movedAt = now;
        this.turns.push([now, Math.abs(by)]);
        this.move(by * JOG_BEATS);
      }
      this.turns = this.turns.filter(([t]) => now - t < 500);
      const pans = this.on.main.pans;
      const touched = pans.some((p) => p.touchCount.value > 0);
      const away = pans.some((p, i) => Math.abs((p.normalized.value ?? 0.5) - this.home[i]) > 1e-3);
      const idle = now - this.movedAt > JOG_IDLE_MS;

      const end = this.end();
      if (!end) this.holding = undefined;
      else if (!this.holding) {
        const speed = this.turns.reduce((a, [, d]) => a + d, 0) * 2 * JOG_BEATS;
        this.holding = { since: now, last: now, speed: clamp(speed, HOLD_MIN, HOLD_MAX) };
      } else {
        const h = this.holding;
        // Held: LUNA says so, or the pan has just been sent back and did not go.
        const held = touched || (now - this.homeAt > 100 && now - this.homeAt < 600);
        if (held && now - h.since < HOLD_LIMIT_MS) this.move(end * h.speed * Math.min(now - h.last, 200) / 1000);
        h.last = now;
      }

      if (idle && !this.seeking) this.target = undefined;
      if (away && idle && !touched && now - this.homeAt > JOG_IDLE_MS) {
        this.homeAt = now;
        this.goHome().catch(this.fail);
      }
    }

    move(beats) {
      const t = this.transport;
      if (t.playing.value && t.recordEnabled.value) return;      // never while recording
      this.target = Math.max(0, (this.target ?? t.tick) + Math.round(beats * this.beat));
      this.seek();
    }

    goHome() { return Promise.all(this.on.main.pans.map((p, i) => p.normalized.set(this.home[i]))); }

    // One move at a time, always to the newest target.
    async seek() {
      if (this.seeking) return;
      this.seeking = true;
      const t = this.transport;
      try {
        for (let done; this.target !== undefined && done !== this.target;) {
          done = this.target;
          // Stopped, the playhead follows the play start by itself; waiting for proof only adds steps.
          if (t.playing.value) {
            await t.setPlayStart(done);
            await new Promise((next) => setTimeout(next, PLAYING_SEEK_MS));
          } else await t.playStart.set(done);
        }
      } catch (e) { this.fail(e); } finally { this.seeking = false; }
    }

    // Leave the channel as it was.
    async stop() {
      const c = this.on;
      this.release?.();
      this.release = undefined;
      if (c && !c.disposed) await this.goHome();
      this.on = undefined;
    }
  }

  // Main Out on the last fader. The Fader shows the channels that hold Console 1 in LUNA's order, so
  // Main goes after the channel that would sit on the fader before it. With `every`, each further
  // page ends with a copy: a silent bus whose fader (and mute, unless that is the transport) is Main's.
  class MainPlace {
    constructor({ console1 }) { this.console1 = console1; }

    async others(session) {
      if (!this.console1.ids) await this.console1.plugin();
      const own = new Set([session.master.id, ...copiesOf(session).map((b) => b.id)]);
      const list = [];
      for (const c of session.channelsInOrder) {
        if (own.has(c.id)) continue;
        await once(this, c, () => c.effects.load());
        if (this.console1.slotOf(c)) list.push(c);
      }
      return list;
    }

    // Make or delete copies until there is one for each page after the first. Resolves to the new ones.
    async fit(session, faders, every) {
      const others = every ? await this.others(session) : [];
      const pages = every ? Math.max(1, Math.ceil(others.length / (faders - 1))) : 1;
      const have = copiesOf(session);
      const seen = new Set();
      for (const b of have) {
        if (pageOf(b) > pages || seen.has(pageOf(b))) await b.delete(); else seen.add(pageOf(b));
      }
      const made = [];
      for (let p = 2; p <= pages; p++) {
        if (seen.has(p)) continue;
        const b = await session.newBus({ name: `MAIN p${p}` });
        if (typeof session.master.color.value === 'number') await b.color.set(session.master.color.value);
        made.push(b);
      }
      return made;
    }

    // Resolves to true when something moved, false when there was nothing to do.
    async place(session, faders) {
      const others = await this.others(session);
      if (!others.length) return false;
      let moved = false;
      for (const [i, item] of [session.master, ...copiesOf(session)].entries()) {
        const want = Math.min((i + 1) * (faders - 1), others.length);
        const inOrder = session.channelsInOrder;
        const at = inOrder.findIndex((c) => c.id === item.id);
        if (others.filter((c) => inOrder.indexOf(c) < at).length === want) continue;
        const plan = `${item.id}:${inOrder.map((c) => c.id).join()}`;
        if (this.tried === plan) continue;         // LUNA would not do it the last time either
        this.tried = plan;
        await session.reorder([item], { after: others[want - 1] });
        moved = true;
      }
      return moved;
    }

    // One level for Main and its copies. It starts from Main's, never the other way round.
    async link(session, withMute) {
      const copies = copiesOf(session);
      if (!copies.length || this.linking) return;
      this.linking = true;
      try {
        const all = [session.master, ...copies];
        for (const c of all) await once(this, c, () => c.loadStrip());
        const key = all.map((c) => c.id).join();
        if (this.linked !== key) { this.linked = key; this.last = {}; }
        const same = (a, b) => (typeof a === 'number' ? Math.abs(a - b) < 5e-4 : a === b);
        for (const [name, get] of [['gain', (c) => c.gain.normalized], ...(withMute ? [['mute', (c) => c.mute.real]] : [])]) {
          const props = all.map(get);
          if (props.some((p) => p.value === undefined || p.value === null)) continue;
          const last = this.last[name];
          const from = last === undefined ? props[0] : props.find((p) => !same(p.value, last));
          if (!from) continue;
          const v = from.value;
          this.last[name] = v;
          await Promise.all(props.filter((p) => p !== from && !same(p.value, v)).map((p) => p.set(v)));
        }
        if (!withMute) delete this.last.mute;
      } finally { this.linking = false; }
    }
  }

  globalThis.FaderBridge = { Bridge, Console1, Remote, MainPlace, copiesOf, channels, isTransport, TRANSPORT, STRIPS, DEFAULT_KEYS };
})();
