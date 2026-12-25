// Gives the dashboard what it expects inside Claude, backed by Supabase. Runs before the page script.
// Secret keys are never here: answers, voice and calendar go through the function in supabase/functions/jarvis.
(() => {
  const cfg = window.JARVIS || {};
  let ready, sb;
  const signedIn = new Promise(r => (ready = r));
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  const box = el("div", { id: "login" });
  const say = t => (box.querySelector("p").textContent = t);

  async function start() {
    const email = el("input", { type: "email", placeholder: "Email", required: true, autocomplete: "username" });
    const pass = el("input", { type: "password", placeholder: "Password", required: true, autocomplete: "current-password" });
    const form = el("form", {}, el("h1", { textContent: "JARVIS" }), email, pass, el("button", { textContent: "Sign in" }), el("p"));
    box.append(form); document.body.append(box);
    if (!cfg.url || !cfg.anonKey || !window.supabase) return say("Supabase is not connected yet.");
    sb = window.supabase.createClient(cfg.url, cfg.anonKey);
    const enter = async () => {
      const { data, error } = await sb.from("profiles").select("person").maybeSingle();
      if (error || !data) return say("Your account has no profile yet.");
      location.hash = data.person;
      box.remove();
      document.querySelector("nav").hidden = true;
      ready(database());
      document.dispatchEvent(new Event("jarvis:enter"));
      calendarButton();
      document.body.append(el("button", { id: "out", textContent: "Sign out", onclick: async () => { await sb.auth.signOut(); location.reload(); } }));
    };
    form.onsubmit = async e => {
      e.preventDefault(); say("Signing in…");
      const { error } = await sb.auth.signInWithPassword({ email: email.value, password: pass.value });
      if (error) return say("Wrong email or password.");
      enter();
    };
    const { data } = await sb.auth.getSession();
    if (data.session) enter();
  }

  async function server(action, body, signal) {
    if (!sb) throw new Error("not signed in");
    const { data } = await sb.auth.getSession();
    const r = await fetch(`${cfg.url}/functions/v1/${cfg.fn || "jarvis"}?do=${action}`, {
      method: "POST", signal, body: body instanceof Blob ? body : JSON.stringify(body),
      headers: { apikey: cfg.anonKey, Authorization: "Bearer " + data.session?.access_token, "Content-Type": body instanceof Blob ? body.type : "application/json" },
    });
    if (r.ok) return r;
    const { code } = await r.json().catch(() => ({}));
    throw Object.assign(new Error(code || "failed"), { code });
  }

  // Questions. The tools belong to the page and run here; the conversation only grows, as Claude requires.
  async function sample(prompt, { signal, onText, tools = [], webSearch } = {}) {
    const messages = [{ role: "user", content: prompt }], sources = [];
    let text = "", container;
    for (let step = 0; step < 12; step++) {
      const { content, stop, container: used } = await (await server("answer", {
        messages, container, search: !!webSearch, tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
      }, signal)).json();
      container = used || container;
      for (const b of content) {
        if (b.type === "text") {
          text += b.text; onText?.({ text });
          for (const c of b.citations || []) if (c.url && !sources.some(s => s.url === c.url)) sources.push({ url: c.url, title: c.title });
        }
      }
      if (stop === "refusal") throw new Error("refused");
      if (stop !== "tool_use" && stop !== "pause_turn") return { text, sources };
      messages.push({ role: "assistant", content });
      if (stop === "pause_turn") continue;
      const results = [];
      for (const call of content.filter(b => b.type === "tool_use")) {
        const result = { type: "tool_result", tool_use_id: call.id };
        try {
          const tool = tools.find(t => t.name === call.name);
          if (!tool) throw new Error("No such tool");
          const out = await tool.execute(call.input);
          result.content = typeof out === "string" ? out : JSON.stringify(out ?? "");
        } catch (e) { result.content = e.message; result.is_error = true; }
        results.push(result);
      }
      messages.push({ role: "user", content: results });
    }
    throw new Error("too many steps");
  }
  sample.limits = async () => ({ tools: { maxCount: 20 }, webSearch: true });

  // Nathaniel. Greetings repeat every day, so their sound is kept in this browser and paid for once.
  cfg.speak = async (text, keep) => {
    const store = keep && window.caches ? await caches.open("jarvis-voice").catch(() => null) : null;
    const name = "/voice/" + encodeURIComponent(text), old = await store?.match(name);
    if (old) return old.arrayBuffer();
    const r = await server("speak", { text });
    if (store) await store.put(name, r.clone()).catch(() => {});
    return r.arrayBuffer();
  };
  cfg.events = async (from, to) => (await server("events", { from: from.toISOString(), to: to.toISOString() })).json();

  // Where the browser cannot turn speech into text (an iPhone home-screen app, for one): record, then send.
  function dictation() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return null;
    let recorder = null, final = () => {}, state = () => {};
    return {
      onFinal: f => { final = f; }, onState: f => { state = f; }, active: () => !!recorder,
      async start() {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
        recorder = new MediaRecorder(mic); recorder.parts = []; recorder.mic = mic;
        recorder.ondataavailable = e => recorder?.parts.push(e.data);
        recorder.start(); state({ state: "listening" });
      },
      async stop() {
        const r = recorder; if (!r) return;
        const ended = new Promise(ok => (r.onstop = ok));
        r.stop(); await ended; recorder = null; r.mic.getTracks().forEach(t => t.stop());
        state({ state: "idle" });
        const { text } = await (await server("hear", new Blob(r.parts, { type: r.mimeType || "audio/mp4" }))).json();
        final({ text });
      },
    };
  }

  function calendarButton() {
    const note = document.getElementById("calNote");
    const field = el("input", { type: "url", required: true, placeholder: "https://calendar.google.com/calendar/ical/…", ariaLabel: "Secret address in iCal format" });
    const said = el("p", { className: "sub" });
    const form = el("form", { id: "calForm", hidden: true },
      el("p", { className: "sub", textContent: "On a computer, open Google Calendar, Settings, choose your calendar, and copy “Secret address in iCal format”. Paste it here. Only you can see it, and Jarvis can only read the calendar." }),
      field, el("button", { textContent: "Connect" }), said);
    form.onsubmit = async e => {
      e.preventDefault(); said.textContent = "Connecting…";
      const { error } = await sb.from("calendars").upsert({ address: field.value.trim() }, { onConflict: "owner" });
      if (error) { said.textContent = "That is not a Google Calendar iCal address."; return; }
      field.value = ""; said.textContent = ""; form.hidden = true;
      document.dispatchEvent(new Event("jarvis:calendar"));
    };
    note.after(el("button", { type: "button", id: "calConnect", textContent: "Connect my calendar", onclick: () => { form.hidden = !form.hidden; } }), form);
  }

  // The same small storage interface the dashboard uses inside Claude.
  function database() {
    return { collection(name) {
      if (name !== "todos" && name !== "notes") return { onSnapshot() {}, doc: () => ({}) };
      let next, fail;
      const load = async () => {
        const { data, error } = await sb.from(name).select("id,data");
        if (error) return fail && fail(error);
        next && next({ docs: data.map(r => ({ id: r.id, data: () => r.data })) });
      };
      const done = async q => { const { error } = await q; if (error) throw error; await load(); };
      return {
        onSnapshot(n, f) { next = n; fail = f; load(); document.addEventListener("visibilitychange", () => document.hidden || load()); },
        doc: id => ({
          set: data => done(sb.from(name).upsert({ id, data }, { onConflict: "owner,id" })),
          delete: () => done(sb.from(name).delete().eq("id", id)),
        }),
      };
    } };
  }

  const parts = { db: () => signedIn, sample: () => sample, dictation };
  window.claude = { use: async name => (parts[name] ? parts[name]() : null) };
  start();
})();
