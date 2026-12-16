/* ==========================================================================
   BMW Bridge — Diagnostic Workbench Frontend (Zero-Write, 100% Offline)
   ========================================================================== */
(() => {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTime(ts) {
    if (!ts) return "";
    // #7: locale must follow the operator's selection; en-GB keeps the 24h clock used in diagnostics.
    const locale = { en: "en-GB", sv: "sv-SE" }[state.lang] || "pl-PL";
    return new Date(Number(ts) * 1000).toLocaleTimeString(locale, { hour12: false });
  }

  function fmtBytes(n) {
    const v = Number(n || 0);
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function fetchJson(url, opts) {
    try {
      const r = await fetch(url, opts);
      const data = await r.json();
      data._http_status = r.status;
      return data;
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  function renderKvTable(rows) {
    return `<table class="kv-table"><tbody>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td class="mono">${esc(v)}</td></tr>`).join("")}</tbody></table>`;
  }

  function renderIstaDocRow(d, forceWiring = false, snippetLen = 170) {
    const did = d.doc_id || d.id || "";
    const dtype = String(d.info_type || d.doc_type || "DOC");
    const isSvg = forceWiring || dtype.toUpperCase().includes("SSP");
    return `
      <button class="list-row" type="button" data-open-doc="${esc(did)}" data-open-kind="${isSvg ? "wiring" : "doc"}" data-source-db="${esc(d.source_db || "")}">
        <span class="list-row-title"><span class="tag tag-accent">${esc(dtype)}</span> ${esc(d.title || did)}</span>
        <span class="list-row-sub mono">ID ${esc(did)} ${d.validity ? `(${esc(d.validity)})` : ""}</span>
        ${d.snippet ? `<span class="list-row-snippet">${esc(String(d.snippet).slice(0, snippetLen))}</span>` : ""}
      </button>
    `;
  }

  function makeEmptyPeaks() {
    return { rpm: null, speed: null, boost: null, oil: null, minVolt: null, zero100: null };
  }

  // Pick the string for the active language. `sv` may be omitted; Swedish then falls back to English.
  function L(pl, en, sv) {
    if (state.lang === "sv") return sv ?? en;
    return state.lang === "en" ? en : pl;
  }

  /* #3: the server now emits a full English arm for every narration string, so the cockpit simply picks
     the matching field. The previous implementation string-matched Polish against a 7-entry table and
     discarded the narration as `MCP tool: <name>` whenever it missed (~88% of calls). `enText` may be
     absent when reading a state file written by an older bridge build; fall back to the Polish arm then,
     which is still strictly better than dropping the narration. Swedish falls back to English, then Polish. */
  function pickNarration(plText, enText, svText) {
    const pl = cleanUiCopy(plText || "");
    if (state.lang === "pl") return pl;
    const en = cleanUiCopy(enText || "");
    if (state.lang === "sv") return cleanUiCopy(svText || "") || en || pl;
    return en || pl;
  }

  function renderPeaks() {
    const na = L("brak", "N/A", "–");
    $("#pk-rpm").textContent = state.peaks.rpm != null ? `${Math.round(state.peaks.rpm)} rpm` : na;
    $("#pk-speed").textContent = state.peaks.speed != null ? `${Math.round(state.peaks.speed)} km/h` : na;
    $("#pk-boost").textContent = state.peaks.boost != null ? `${state.peaks.boost.toFixed(2)} bar` : na;
    $("#pk-oil").textContent = state.peaks.oil != null ? `${Math.round(state.peaks.oil)} °C` : na;
    $("#pk-volt").textContent = state.peaks.minVolt != null ? `${state.peaks.minVolt.toFixed(2)} V` : na;
    $("#pk-0100").textContent = state.peaks.zero100 != null ? `${state.peaks.zero100.toFixed(2)} s` : na;
  }

  // #6: single writer for the sample-count badge, so applyUiLang() can repaint it from state rather
  // than waiting for the next sample — which never arrives once polling stops or in Observer mode.
  function renderSampleMeta() {
    const n = state.samples.length;
    $("#gauge-sample-meta").textContent = L(`${n} próbek`, `${n} samples`, `${n} prover`);
  }

  function resetPeaks() {
    state.peaks = makeEmptyPeaks();
    state.zero100StartTs = null;
    state.zero100Armed = false;
    renderPeaks();
  }

  // ------------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------------
  const state = {
    mode: "observer",
    latest: null,
    lastAutoFollowKey: "",
    lastAutoFollowPayload: null,
    esysLoaded: false,
    esysData: null,
    // #6: caches that let applyUiLang() repaint already-rendered panels without a refetch
    presets: null,
    istaLast: null,
    dictFilter: "",
    esysFileLast: null,
    lastEdiabasScalars: null,
    lastRawReadingRows: null,

    pollingTimer: null,
    pollingActive: false,
    pollingYielded: false,
    // "" while snapshots arrive; "state" when /api/state failed at boot, "sse" after the stream errored.
    // While set, the last snapshot is stale and the bus status is shown as unknown, never as free.
    linkLost: "",
    demoTimer: null,
    demoTick: 0,
    samples: [],
    peaks: makeEmptyPeaks(),
    zero100StartTs: null,
    zero100Armed: false,
    lastLiveVin: "",
    autoFollowGen: 0,
    esysFileGen: 0,
    csSearchGen: 0,

    svgScale: 1,
    svgX: 0,
    svgY: 0,
    svgDragging: false,
    svgDragStart: { x: 0, y: 0 },
  };

  // ------------------------------------------------------------------------
  // Navigation & Keyboard Shortcuts
  // ------------------------------------------------------------------------
  const TAB_ORDER = ["overview", "ista", "telemetry", "esys", "safety"];

  function switchTab(tabId) {
    $$(".rail-btn").forEach((b) => {
      const active = b.dataset.tab === tabId;
      b.classList.toggle("active", active);
      if (active) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${tabId}`));
    if (tabId === "esys" && !state.esysLoaded) loadEsysOverview();
    if (tabId === "telemetry") drawAllCharts();
  }

  $$(".rail-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $$(".subnav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sub = btn.dataset.sub;
      $$(".subnav-btn").forEach((b) => {
        const active = b.dataset.sub === sub;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      $$(".subview").forEach((p) => p.classList.toggle("active", p.id === `sub-${sub}`));
    });
  });

  document.addEventListener("keydown", (e) => {
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector("dialog[open]")) return; // no tab shortcuts behind an open dialog
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < TAB_ORDER.length) {
      switchTab(TAB_ORDER[idx]);
    } else if (e.key === "/") {
      e.preventDefault();
      switchTab("ista");
      $("#ista-query").focus();
    }
  });

  function setMode(mode) {
    state.mode = mode;
    const obs = mode === "observer";
    $("#btn-mode-observer").classList.toggle("active", obs);
    $("#btn-mode-observer").setAttribute("aria-pressed", obs ? "true" : "false");
    $("#btn-mode-live").classList.toggle("active", !obs);
    $("#btn-mode-live").setAttribute("aria-pressed", !obs ? "true" : "false");
    if (obs) {
      stopLivePolling();
      $("#yield-banner").classList.add("hidden");
    } else {
      switchTab("telemetry");
    }
  }

  $("#btn-mode-observer").addEventListener("click", () => setMode("observer"));
  $("#btn-mode-live").addEventListener("click", () => setMode("live"));

  // ------------------------------------------------------------------------
  // Native <dialog> Media Viewer (zero broken <img> in initial DOM)
  // ------------------------------------------------------------------------
  const mediaDialog = $("#media-dialog");
  function openMediaDialog(url, caption) {
    const stage = $("#media-dialog-stage");
    stage.innerHTML = "";
    const img = document.createElement("img");
    img.src = url;
    img.alt = caption || L("Ilustracja ISTA+", "ISTA+ illustration", "ISTA+-illustration");
    stage.appendChild(img);
    $("#media-dialog-cap").textContent = caption || L("Podgląd grafiki ISTA+", "ISTA+ image preview", "Förhandsvisning av ISTA+-bild");
    mediaDialog.showModal();
  }
  function closeMediaDialog() {
    mediaDialog.close();
    $("#media-dialog-stage").innerHTML = "";
  }
  $("#media-dialog-close").addEventListener("click", closeMediaDialog);
  mediaDialog.addEventListener("click", (e) => {
    if (e.target === mediaDialog) closeMediaDialog();
  });

  function wireMediaClicks(root) {
    root.querySelectorAll("[data-media-url]").forEach((el) => {
      el.addEventListener("click", () => openMediaDialog(el.dataset.mediaUrl, el.dataset.mediaCap || ""));
    });
  }

  function wireDocOpenClicks(root) {
    root.querySelectorAll("[data-open-doc]").forEach((el) => {
      el.addEventListener("click", () => {
        const docId = el.dataset.openDoc;
        const kind = el.dataset.openKind || "doc";
        const sourceDb = el.dataset.sourceDb || "";
        switchTab("ista");
        if (kind === "wiring") openIstaWiring(docId, sourceDb);
        else openIstaDocument(docId, sourceDb);
      });
    });
  }

  // ------------------------------------------------------------------------
  // Topbar, AI Strip, ECU Matrix, MCP Stream & Safety Render
  // ------------------------------------------------------------------------
  /* The header pill is the operator's at-a-glance "is the bus free" signal, so it may only turn green on
     a fresh snapshot that says CLEAR. A missing shield_state, a failed /api/state or a dropped SSE stream
     all render as "unknown" (amber); otherwise a language switch would repaint the last CLEAR snapshot
     green while the stream is down. */
  function renderShieldPill(shield) {
    const sp = $("#shield-pill");
    const txt = $("#shield-text");
    if (!sp || !txt) return;
    sp.classList.remove("state-ok", "state-warn", "state-danger");
    const sh = shield || {};
    const shState = state.linkLost ? "" : (sh.shield_state || "");
    sp.title = state.linkLost ? "" : L(sh.reason_pl || "", sh.reason_en || sh.reason_pl || "", sh.reason_sv || sh.reason_en || sh.reason_pl || "");
    if (!shState) {
      sp.classList.add("state-warn");
      txt.textContent = state.linkLost === "sse"
        ? L("Status magistrali nieznany (brak SSE)", "Bus status unknown (no SSE)", "Bussens status okänd (ingen SSE)")
        : L("Status magistrali nieznany", "Bus status unknown", "Bussens status okänd");
    } else if (shState === "CLEAR") {
      sp.classList.add("state-ok");
      txt.textContent = L("Magistrala wolna", "Bus free", "Bussen ledig");
    } else if (shState === "UNRESOLVED_LATCH") {
      sp.classList.add("state-danger");
      txt.textContent = L("Blokada UNKNOWN", "UNKNOWN Latch", "UNKNOWN-spärr");
    } else {
      sp.classList.add("state-warn");
      const rem = sh.cooldown_remaining_s ? ` (${sh.cooldown_remaining_s} s)` : "";
      const labels = {
        AI_ACTIVE: L("AI aktywne", "AI active", "AI aktiv"),
        AI_COOLDOWN: L("Wyciszanie po AI", "AI cooldown", "Paus efter AI"),
        PLAN_PENDING: L("Aktywny plan_hash", "Pending plan_hash", "Väntande plan_hash"),
        BUS_LOCKED: L("Magistrala zajęta", "Bus locked", "Bussen låst"),
        EXTERNAL_BMW_TOOL: L("Zewnętrzne narzędzie BMW", "External BMW tool", "Externt BMW-verktyg"),
      };
      txt.textContent = `${labels[shState] || shState}${rem}`;
    }
  }

  function applyStateSnapshot(st) {
    if (!st || !st.ok) return;
    state.latest = st;

    const ai = st.ai_state || {};
    const shield = st.shield || {};
    const vctx = st.vehicle_context || {};
    const arb = st.arbiter || {};
    const scfg = st.safety_config || {};

    // Top instrument bar
    const na = L("brak", "N/A", "–");
    const vin = vctx.vin || ai.vin || "";
    $("#top-vin").textContent = vin || L("Brak sesji", "No session", "Ingen session");
    if (state.telemetryMode === "live" && state.lastLiveVin && vin && vin !== state.lastLiveVin) {
      resetTelemetryBuffer("live", true);
    }
    if (vin) state.lastLiveVin = vin;
    const iface = vctx.interface || scfg.default_interface || "ENET";
    const ip = vctx.target_ip || scfg.default_enet_ip || "";
    $("#top-iface").textContent = ip ? `${iface} ${ip}` : iface;
    $("#top-volt").textContent = vctx.voltage_v != null ? `${Number(vctx.voltage_v).toFixed(2)} V` : na;
    $("#top-rpm").textContent = vctx.rpm != null ? `${Math.round(Number(vctx.rpm))} rpm` : na;
    $("#top-speed").textContent = vctx.vehicle_speed_kmh != null ? `${Math.round(Number(vctx.vehicle_speed_kmh))} km/h` : na;

    renderShieldPill(shield);

    // AI-Priority Yield banner
    if (state.pollingActive && !shield.live_polling_allowed) {
      state.pollingYielded = true;
      $("#yield-banner-text").textContent = pickNarration(
        shield.reason_pl || "Odczyt live wstrzymany. AI przejęło magistralę.",
        shield.reason_en || "Live read paused. AI acquired the vehicle bus.",
        shield.reason_sv || "Live-avläsningen är pausad. AI har tagit över bussen.",
      );
      $("#yield-banner").classList.remove("hidden");
    } else if (state.pollingActive && shield.live_polling_allowed && state.pollingYielded) {
      state.pollingYielded = false;
      $("#yield-banner").classList.add("hidden");
    } else if (!state.pollingActive) {
      $("#yield-banner").classList.add("hidden");
    }

    // AI status strip
    const strip = $("#ai-strip");
    strip.classList.toggle("is-active", Boolean(ai.ai_active));
    strip.classList.toggle("is-danger", ai.severity === "danger" || shield.shield_state === "UNRESOLVED_LATCH");
    $("#ai-phase").textContent = ai.current_phase || "IDLE";
    $("#ai-narration").textContent = pickNarration(
      ai.narration_pl || "Gotowy. Oczekiwanie na polecenie MCP.",
      ai.narration_en || "Ready. Waiting for MCP command.",
      ai.narration_sv || "Redo. Väntar på ett MCP-kommando.",
    );
    $("#ai-detail").textContent = pickNarration(
      ai.detail_pl || "Nasłuch strumienia MCP w trybie pasywnym.",
      ai.detail_en || "Passive MCP event stream monitor.",
      ai.detail_sv || "Passiv avlyssning av MCP-händelseströmmen.",
    );
    $("#ai-tool").textContent = ai.current_tool || L("brak narzędzia", "no tool", "inget verktyg");
    const badge = $("#ai-badge");
    badge.textContent = ai.badge || L("Czuwanie", "Standby", "Viloläge");
    badge.className = `tag tag-${ai.severity || "info"}`;
    const callsN = ai.tool_call_count || 0;
    $("#ai-call-count").textContent = L(`${callsN} wywołań`, `${callsN} calls`, `${callsN} anrop`);

    const dmes = (scfg.protected_dme_addresses || ["0x12", "0x13"]).join(" / ");
    const dmeLockEl = $("#hero-dme-lock");
    if (scfg.dme_protection_enabled) {
      dmeLockEl.textContent = L(`DME ${dmes} chronione`, `DME ${dmes} protected`, `DME ${dmes} skyddade`);
      dmeLockEl.className = "tag tag-danger mono";
    } else {
      dmeLockEl.textContent = L("DME: pełny dostęp (odblokowane)", "DME: full access (unlocked)", "DME: full åtkomst (upplåst)");
      dmeLockEl.className = "tag tag-ok mono";
    }

    const planBadge = $("#ai-plan-badge");
    if (ai.pending_plan_hash_prefix) {
      planBadge.textContent = `Plan ${ai.pending_plan_hash_prefix}`;
      planBadge.classList.remove("hidden");
    } else {
      planBadge.classList.add("hidden");
    }

    // ECU Topology Matrix (VIN-scoped so previous vehicle faults never bleed into new VIN, #54)
    renderEcuMatrix(st.ecu_catalog || [], ai, scfg, vin);

    // MCP Stream
    renderStream(st.recent_events || []);

    // Auto-Follow Inspector
    if ($("#chk-autofollow").checked && ai.last_auto_follow) {
      const afKey = `${ai.last_auto_follow.ts}:${ai.last_auto_follow.type}:${ai.last_auto_follow.doc_id || ai.last_auto_follow.stream_id || ai.last_auto_follow.query || ai.last_auto_follow.fault_hex || ""}`;
      if (afKey !== state.lastAutoFollowKey) {
        state.lastAutoFollowKey = afKey;
        // #6: remember the payload so a language switch can repaint the pane. The guard above exists
        // to stop every /api/state poll from refetching the spotlight's document, but it also meant
        // applyStateSnapshot() skipped the pane entirely when called from applyUiLang().
        state.lastAutoFollowPayload = ai.last_auto_follow;
        renderAutoFollow(ai.last_auto_follow);
      }
    }

    // Piggyback readings into instruments when idle (also clear stale readings when absent, #56)
    if (!state.demoTimer && !state.pollingActive) {
      updateInstrument("inst-volt", vctx.voltage_v ?? null, 10, 15.5, 2);
      updateInstrument("inst-rpm", vctx.rpm ?? null, 0, 7500, 0);
      updateInstrument("inst-speed", vctx.vehicle_speed_kmh ?? null, 0, 280, 0);
    }

    // Safety & Arbiter view
    renderSafetyView(arb, scfg, shield, st.audit_tail || []);
  }

  function cleanUiCopy(txt) {
    return String(txt || "").replace(/[\u{1F300}-\u{1FAFF}\u26A1\u26D4\u26A0\uFE0F]/gu, "").trim();
  }

  function renderEcuMatrix(catalog, ai, scfg, currentVin) {
    const grid = $("#ecu-topology-grid");
    const rawHealth = ai.last_health_snapshot || {};
    const curV = String(currentVin || "").trim().toUpperCase();
    const hV = String(rawHealth.vin || "").trim().toUpperCase();
    const health = (curV && hV && curV !== hV) ? {} : rawHealth;
    const faultEcus = new Set();
    const okEcus = new Set();

    (health.fault_ecu_ids || []).forEach((tok) => {
      const s = String(tok || "").toUpperCase();
      if (s) faultEcus.add(s);
    });
    (health.dtcs || []).forEach((d) => {
      [d.group, d.ecu, d.sgbd, d.module].forEach((tok) => {
        const s = String(tok || "").toUpperCase();
        if (s) faultEcus.add(s);
      });
    });
    (health.ecus || []).forEach((e) => {
      if (!e || e.responding === false || e.dtc_read_ok === false) return;
      [e.group, e.name, e.ecu, e.sgbd].forEach((tok) => {
        const s = String(tok || "").toUpperCase();
        if (s) okEcus.add(s);
      });
    });
    const activeTarget = String(ai.target_ecu || "").toUpperCase();

    grid.innerHTML = catalog.map((ec) => {
      const nameU = String(ec.name || "").toUpperCase();
      const grpU = String(ec.grp || "").toUpperCase();
      const hexU = String(ec.diag_hex || "").toUpperCase();
      let cls = "ecu-cell";
      if (ec.protected && scfg.dme_protection_enabled) cls += " state-protected";
      if (faultEcus.has(nameU) || faultEcus.has(grpU)) cls += " state-fault";
      else if (okEcus.has(nameU) || okEcus.has(grpU)) cls += " state-ok";
      if (activeTarget && (nameU.includes(activeTarget) || grpU.includes(activeTarget) || hexU.includes(activeTarget))) {
        cls += " state-active";
      }
      const shortQuery = String(ec.name || "").split("/")[0].trim();
      return `
        <button class="${cls}" type="button" data-ecu-query="${esc(shortQuery)}" title="${esc(ec.role)} (${esc(ec.grp)}). ${esc(L("Kliknij, aby wyszukać schematy w ISTA+.", "Click to search ISTA+ for diagrams.", "Klicka för att söka kopplingsscheman i ISTA+."))}">
          <span class="ecu-row-top">
            <span class="ecu-name">${esc(ec.name)}</span>
            <span class="ecu-hex mono">${esc(ec.diag_hex)}</span>
          </span>
          <span class="ecu-role">${esc(ec.role)}</span>
        </button>
      `;
    }).join("");

    grid.querySelectorAll("[data-ecu-query]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchTab("ista");
        $("#ista-mode").value = "wiring";
        $("#ista-query").value = btn.dataset.ecuQuery;
        runIstaSearch();
      });
    });
  }

  function renderStream(events) {
    const el = $("#mcp-timeline");
    const visible = events.slice(0, 50);
    $("#timeline-count").textContent = events.length > 50
      ? L(`50 z ${events.length} zdarzeń`, `50 of ${events.length} events`, `50 av ${events.length} händelser`)
      : L(`${events.length} zdarzeń`, `${events.length} events`, `${events.length} händelser`);
    if (!events.length) {
      el.innerHTML = `<div class="empty-box"><p>${esc(L("Brak zarejestrowanych wywołań w tej sesji. Uruchom narzędzie MCP w czacie, aby zobaczyć jego przebieg i czas wykonania.", "No recorded tool calls in this session yet. Invoke an MCP tool in chat to watch its progress and latency.", "Inga registrerade verktygsanrop i den här sessionen ännu. Anropa ett MCP-verktyg i chatten för att följa förlopp och svarstid."))}</p></div>`;
      return;
    }
    const endedIds = new Set(events.filter((e) => e && e.stage === "end" && e.id).map((e) => e.id));
    el.innerHTML = visible.map((ev) => {
      const sev = ev.severity || "info";
      const dur = ev.duration_ms != null
        ? `${Math.round(ev.duration_ms)} ms`
        : (ev.stage === "start" ? (endedIds.has(ev.id) ? L("zakończone", "completed", "klar") : L("w toku", "running", "pågår")) : "");
      return `
        <div class="stream-row">
          <div class="stream-top">
            <span class="tag tag-${esc(sev)}">${esc(ev.badge || ev.phase || "MCP")}</span>
            <span class="mono" style="font-size:11.5px;color:var(--fg-muted);">${esc(fmtTime(ev.ts))}${dur ? ` (${esc(dur)})` : ""}</span>
          </div>
          <div class="stream-title">${esc(pickNarration(ev.title_pl || ev.tool, ev.title_en || ev.tool, ev.title_sv || ev.tool))}</div>
          ${ev.detail_pl ? `<div class="stream-detail">${esc(pickNarration(ev.detail_pl, ev.detail_en, ev.detail_sv))}</div>` : ""}
          <div class="stream-meta mono">
            <span>${esc(ev.tool || "")}</span>
            ${ev.target_ecu ? `<span>ECU ${esc(ev.target_ecu)}</span>` : ""}
            ${ev.vin ? `<span>VIN ${esc(ev.vin)}</span>` : ""}
          </div>
        </div>
      `;
    }).join("");
  }

  async function renderAutoFollow(af) {
    const myGen = (state.autoFollowGen = (state.autoFollowGen || 0) + 1);
    const body = $("#spotlight-body");
    $("#spotlight-type").textContent = L(af.title, af.title_en || af.title, af.title_sv || af.title_en || af.title) || af.type || L("Kontekst", "Context", "Kontext");

    if (af.type === "fault" && af.fault_hex) {
      body.innerHTML = `<div class="empty-box"><p>${esc(L(`Wczytywanie opisu błędu ${af.fault_hex}...`, `Loading fault description ${af.fault_hex}...`, `Läser in felbeskrivningen ${af.fault_hex}...`))}</p></div>`;
      const data = await fetchJson(`/api/ista/fault/${encodeURIComponent(af.fault_hex)}`);
      if (myGen !== state.autoFollowGen) return;
      body.innerHTML = buildFaultHtml(data, true);
      wireDocOpenClicks(body);
    } else if (af.type === "document" && af.doc_id) {
      body.innerHTML = `<div class="empty-box"><p>${esc(L(`Wczytywanie dokumentu ${af.doc_id}...`, `Loading document ${af.doc_id}...`, `Läser in dokumentet ${af.doc_id}...`))}</p></div>`;
      const data = await fetchJson(`/api/ista/document/${encodeURIComponent(af.doc_id)}`);
      if (myGen !== state.autoFollowGen) return;
      body.innerHTML = buildDocumentHtml(data);
      wireMediaClicks(body);
    } else if (af.type === "wiring" && af.doc_id) {
      body.innerHTML = `<div class="empty-box"><p>${esc(L(`Wczytywanie schematu ${af.doc_id}...`, `Loading diagram ${af.doc_id}...`, `Läser in schemat ${af.doc_id}...`))}</p></div>`;
      const data = await fetchJson(`/api/ista/wiring/${encodeURIComponent(af.doc_id)}`);
      if (myGen !== state.autoFollowGen) return;
      if (data.svg_url) {
        body.innerHTML = `
          <div style="margin-bottom:10px;">
            <button class="btn btn-sm btn-primary" id="btn-af-wiring" type="button">${esc(L("Otwórz schemat z powiększeniem w ISTA+", "Open the diagram zoomed in ISTA+", "Öppna zoombart schema i ISTA+"))}</button>
          </div>
          <div class="media-item" data-media-url="${esc(data.svg_url)}" data-media-cap="${esc(af.title)}">
            <img src="${esc(data.svg_url)}" alt="${esc(af.title)}" style="height:260px;" />
          </div>
        `;
        wireMediaClicks(body);
        body.querySelector("#btn-af-wiring").addEventListener("click", () => {
          switchTab("ista");
          openIstaWiring(af.doc_id);
        });
      } else {
        body.innerHTML = `<div class="empty-box"><p>${esc(L(`Schemat ${af.doc_id} nie zawiera grafiki SVG.`, `Diagram ${af.doc_id} has no SVG graphic.`, `Schemat ${af.doc_id} saknar SVG-grafik.`))}</p></div>`;
      }
    } else if (af.type === "wiring") {
      if (af.media_filename || af.stream_id) {
        const fname = af.media_filename || `ista_stream_${af.stream_id}.svg`;
        const sUrl = `/api/media/${encodeURIComponent(fname)}`;
        body.innerHTML = `
          <div class="media-item" data-media-url="${esc(sUrl)}" data-media-cap="${esc(af.title || `Stream ${af.stream_id || fname}`)}">
            <img src="${esc(sUrl)}" alt="${esc(af.title || `Stream ${af.stream_id || fname}`)}" style="height:260px;" />
          </div>
        `;
        wireMediaClicks(body);
      } else if (af.query) {
        body.innerHTML = `<div class="empty-box"><p>${esc(L(`Wyszukiwanie schematów SSP dla „${af.query}”...`, `Searching SSP diagrams for “${af.query}”...`, `Söker SSP-scheman för ”${af.query}”...`))}</p></div>`;
        const data = await fetchJson(`/api/ista/search?info_type=SSP&q=${encodeURIComponent(af.query)}&limit=8`);
        if (myGen !== state.autoFollowGen) return;
        const hits = data.results || [];
        if (hits.length) {
          body.innerHTML = hits.map((h) => `
            <div class="doc-card">
              <div class="doc-title">${esc(h.title || h.doc_id)}</div>
              <div class="doc-meta"><span class="badge">${esc(h.doc_type || "SSP")}</span><span class="mono">${esc(h.doc_id || "")}</span></div>
              <button class="btn btn-sm" data-open-doc="${esc(h.doc_id || "")}" data-open-kind="wiring" data-source-db="${esc(h.source_db || "")}" type="button">${esc(L("Otwórz w ISTA+", "Open in ISTA+", "Öppna i ISTA+"))}</button>
            </div>
          `).join("");
          wireDocOpenClicks(body);
        } else {
          body.innerHTML = `<div class="empty-box"><p>${esc(L(`Brak schematów SSP pasujących do „${af.query}”.`, `No SSP diagrams match “${af.query}”.`, `Inga SSP-scheman matchar ”${af.query}”.`))}</p></div>`;
        }
      } else {
        body.innerHTML = `<div class="empty-box"><p>${esc(L("Oczekiwanie na szczegóły schematu elektrycznego SSP...", "Waiting for SSP wiring diagram details...", "Väntar på detaljer för SSP-kopplingsschemat..."))}</p></div>`;
      }
    } else if (af.type === "health_report") {
      const s = af.summary || {};
      const dtcRows = (af.dtcs || []).slice(0, 15).map((d) => {
        const hex = d.fault_hex || d.code_hex || d.code || d.hex || "";
        return `<tr>
          <td class="mono">${esc(hex)}</td>
          <td>${esc(d.sgbd || d.ecu || d.group || "")}</td>
          <td>${esc(d.ecu_text || d.description || d.text || "")}</td>
          <td>${hex ? `<button class="btn btn-sm" data-open-fault="${esc(hex)}" type="button">ISTA+</button>` : ""}</td>
        </tr>`;
      }).join("");
      body.innerHTML = `
        <div class="summary-bar" style="margin-bottom:10px;">
          <div class="sum-item"><span>${esc(L("Błędy DTC", "DTC faults", "Felkoder (DTC)"))}</span><strong class="mono">${esc(s.dtc_count ?? L("brak", "N/A", "–"))}</strong></div>
          <div class="sum-item"><span>${esc(L("Sterowniki", "Control units", "Styrdon"))}</span><strong class="mono">${esc(s.ecus_scanned ?? L("brak", "N/A", "–"))}</strong></div>
          <div class="sum-item"><span>${esc(L("Napięcie KL30", "KL30 voltage", "KL30-spänning"))}</span><strong class="mono">${s.voltage_v != null ? `${Number(s.voltage_v).toFixed(2)} V` : esc(L("brak", "N/A", "–"))}</strong></div>
        </div>
        ${dtcRows
          ? `<table class="grid-table"><thead><tr><th>${esc(L("Kod", "Code", "Felkod"))}</th><th>ECU</th><th>${esc(L("Opis", "Description", "Beskrivning"))}</th><th>${esc(L("Akcja", "Action", "Åtgärd"))}</th></tr></thead><tbody>${dtcRows}</tbody></table>`
          : (s.dtc_count == null
            ? `<div class="empty-box"><p>${esc(L("Liczba błędów DTC nieznana (szczegóły w pełnym raporcie).", "DTC fault count unknown (details in the full report).", "Antalet felkoder är okänt (detaljer i den fullständiga rapporten)."))}</p></div>`
            : Number(s.dtc_count) > 0
            ? `<div class="empty-box"><p>${esc(L(`Wykryto ${s.dtc_count} błędów DTC (szczegóły w pełnym raporcie).`, `${s.dtc_count} DTC faults detected (details in the full report).`, `${s.dtc_count} felkoder hittades (detaljer i den fullständiga rapporten).`))}</p></div>`
            : `<div class="empty-box"><p>${esc(L("Nie wykryto błędów DTC.", "No DTC faults detected.", "Inga felkoder hittades."))}</p></div>`)}
      `;
      body.querySelectorAll("[data-open-fault]").forEach((btn) => {
        btn.addEventListener("click", () => {
          switchTab("ista");
          $("#ista-mode").value = "fault";
          $("#ista-query").value = btn.dataset.openFault;
          runIstaSearch();
        });
      });
    } else if (af.type === "diff") {
      const rows = (af.differences || []).slice(0, 25).map((d) => `
        <tr>
          <td class="mono">${esc(d.did_hex || d.datagroup || d.did || d.group || d.ecu || "")}</td>
          <td>${esc(d.function_name || d.function || d.name || d.key || "")}</td>
          <td class="mono" style="color:var(--danger);">${esc(d.option_a || d.value_a_hex || (d.before ?? d.old ?? ""))}</td>
          <td class="mono" style="color:var(--ok);">${esc(d.option_b || d.value_b_hex || (d.after ?? d.new ?? ""))}</td>
        </tr>
      `).join("");
      body.innerHTML = rows
        ? `<table class="grid-table"><thead><tr><th>${esc(L("Grupa", "Group", "Grupp"))}</th><th>${esc(L("Parametr", "Parameter", "Parameter"))}</th><th>${esc(L("Przed", "Before", "Före"))}</th><th>${esc(L("Po", "After", "Efter"))}</th></tr></thead><tbody>${rows}</tbody></table>`
        : `<div class="empty-box"><p>${esc(L(`Liczba wykrytych różnic: ${af.diff_count ?? "brak"}.`, `Differences detected: ${af.diff_count ?? "N/A"}.`, `Antal skillnader: ${af.diff_count ?? "–"}.`))}</p></div>`;
    }
  }

  function renderSafetyView(arb, scfg, shield, auditTail) {
    const unres = arb.unresolved_operation || {};
    const rawOwner = String(arb.owner || "");
    const holder = (arb.locked && rawOwner && rawOwner.toLowerCase() !== "none") ? rawOwner : "";
    const esysOpen = Boolean(arb.esys_server_connection_open);

    const badge = $("#arb-state-badge");
    // Same rule as the header pill: no fresh shield state means unknown, never free.
    const shState = state.linkLost ? "" : (shield.shield_state || "");
    if (unres.active || shState === "UNRESOLVED_LATCH") {
      badge.textContent = L("Blokada UNKNOWN", "UNKNOWN latch", "UNKNOWN-spärr");
      badge.className = "tag tag-danger";
    } else if (shState === "EXTERNAL_BMW_TOOL") {
      badge.textContent = L("Zewnętrzne narzędzie BMW", "External BMW tool", "Externt BMW-verktyg");
      badge.className = "tag tag-warn";
    } else if (!shState && !arb.locked && !holder && !esysOpen) {
      badge.textContent = L("Status nieznany", "Status unknown", "Läge okänt");
      badge.className = "tag tag-warn";
    } else if (arb.locked || holder || esysOpen || shState !== "CLEAR") {
      const shLabel = holder || (esysOpen ? "esys_server" : (shState || L("nieznany", "unknown", "okänd")));
      badge.textContent = L(`Zajęta (${shLabel})`, `Busy (${shLabel})`, `Upptagen (${shLabel})`);
      badge.className = "tag tag-warn";
    } else {
      badge.textContent = L("Wolna", "Free", "Ledig");
      badge.className = "tag tag-ok";
    }

    const extProcs = Array.isArray(arb.external_bmw_processes) ? arb.external_bmw_processes : [];
    const extState = {
      clear: L("brak", "none", "inga"),
      present: L("wykryte", "detected", "upptäckta"),
    }[arb.external_bus_state?.state] ?? L("nieznany", "unknown", "okänt");
    const arbRows = [
      [L("Tarcza priorytetu AI", "AI priority shield", "AI-prioritetsskydd"), shield.shield_state || L("brak", "N/A", "–")],
      [
        L("Posiadacz magistrali", "Bus holder", "Bussens låsägare"),
        holder
          || (esysOpen ? "esys_server" : "")
          || (shState === "CLEAR" && !arb.locked ? L("brak (wolna)", "none (free)", "ingen (ledig)") : L("brak", "N/A", "–")),
      ],
      [L("Sesja E-Sys Server", "E-Sys Server session", "E-Sys Server-session"), esysOpen ? L("Aktywna", "Open", "Öppen") : L("Zamknięta", "Closed", "Stängd")],
      [L("Zewnętrzne procesy BMW", "External BMW processes", "Externa BMW-processer"), extProcs.length ? extProcs.join(", ") : extState],
      [
        L("Blokada unresolved", "Unresolved latch", "Olöst spärr"),
        unres.active
          ? L(`Aktywna (${unres.operation || "nieznana"})`, `Active (${unres.operation || "unknown"})`, `Aktiv (${unres.operation || "okänd"})`)
          : L("Brak", "None", "Ingen"),
      ],
      [L("Tryb serwera UI", "UI server mode", "UI-serverns läge"), L("Zero-Write (brak endpointów zapisu)", "Zero-Write (no write endpoints)", "Zero-Write (inga skrivendpoints)")],
    ];
    $("#arbiter-details").innerHTML = renderKvTable(arbRows);

    const safRows = [
      [
        L("Ochrona DME / DDE", "DME / DDE protection", "DME-/DDE-skydd"),
        scfg.dme_protection_enabled
          ? L(`Aktywna (${(scfg.protected_dme_addresses || []).join(", ")})`, `Active (${(scfg.protected_dme_addresses || []).join(", ")})`, `Aktivt (${(scfg.protected_dme_addresses || []).join(", ")})`)
          : L("Wyłączona — pełny dostęp", "Disabled — full access", "Avstängt – full åtkomst"),
      ],
      [L("Minimalne napięcie (kodowanie)", "Minimum voltage (coding)", "Minsta spänning (kodning)"), `${scfg.min_voltage_coding_v ?? 12.2} V`],
      [L("Minimalne napięcie (flash)", "Minimum voltage (flash)", "Minsta spänning (flash)"), `${scfg.min_voltage_flash_v ?? 13.2} V`],
      [L("Wymagany Golden Backup", "Golden Backup required", "Golden Backup krävs"), scfg.require_golden_backup ? L("Tak", "Yes", "Ja") : L("Nie", "No", "Nej")],
      [
        L("Wymagana świeża telemetria", "Fresh telemetry required", "Färsk telemetri krävs"),
        scfg.require_measured_telemetry_for_live_writes ? L("Tak (RPM=0, 0 km/h)", "Yes (RPM=0, 0 km/h)", "Ja (RPM=0, 0 km/h)") : L("Nie", "No", "Nej"),
      ],
      [
        L("Mutujący TestAutomation", "Mutating TestAutomation", "Muterande TestAutomation"),
        scfg.allow_mutating_test_automation ? L("Dozwolony", "Allowed", "Tillåten") : L("Zablokowany", "Blocked", "Blockerad"),
      ],
    ];
    $("#safety-details").innerHTML = renderKvTable(safRows);

    $("#audit-count").textContent = L(`${auditTail.length} wpisów`, `${auditTail.length} entries`, `${auditTail.length} poster`);
    if (!auditTail.length) {
      $("#audit-log-table").innerHTML = `<div class="empty-box"><p>${esc(L("Brak wpisów w dzienniku audytu.", "No entries in the audit log.", "Inga poster i granskningsloggen."))}</p></div>`;
    } else {
      $("#audit-log-table").innerHTML = `
        <table class="grid-table">
          <thead><tr><th>${esc(L("Czas", "Time", "Tid"))}</th><th>${esc(L("Zdarzenie", "Event", "Händelse"))}</th><th>${esc(L("Faza", "Phase", "Fas"))}</th><th>VIN</th><th>${esc(L("Szczegóły", "Details", "Detaljer"))}</th></tr></thead>
          <tbody>
            ${auditTail.map((r) => {
              const p = (r && typeof r.payload === "object" && r.payload) ? r.payload : {};
              const phase = p.phase || p.risk || r.phase || r.risk || "audit";
              const vin = p.vin || r.vin || "";
              const detail = p.reason || p.op || p.operation || p.action || p.cmd || p.procedure || p.target || r.reason || r.op || r.operation || JSON.stringify(p && Object.keys(p).length ? p : r).slice(0, 150);
              return `
              <tr>
                <td class="mono">${esc(r.ts || r.timestamp || r.timestamp_utc || "")}</td>
                <td class="mono">${esc(r.event || r.audit_event || r._source || "")}</td>
                <td><span class="tag tag-accent">${esc(phase)}</span></td>
                <td class="mono">${esc(vin)}</td>
                <td>${esc(detail)}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      `;
    }
  }

  // ------------------------------------------------------------------------
  // VIEW 2: ISTA+ SEARCH, REPAIR IMAGES & SVG PAN/ZOOM
  // ------------------------------------------------------------------------
  function buildFaultHtml(data, compact = false) {
    if (!data || !data.ok) {
      return `<div class="empty-box"><p>${esc(L(`Brak wyników w lokalnej bazie ISTA+: ${data?.error || "nie znaleziono"}.`, `No results in the local ISTA+ database: ${data?.error || "not found"}.`, `Inga träffar i den lokala ISTA+-databasen: ${data?.error || "hittades inte"}.`))}</p></div>`;
    }
    const faults = data.fault_matches || data.faults || [];
    const docs = data.related_documents || data.documents || data.results || [];
    let html = "";
    if (faults.length) {
      html += `<h3>${esc(L(`Opisy błędu (${faults.length})`, `Fault descriptions (${faults.length})`, `Felbeskrivningar (${faults.length})`))}</h3>`;
      html += faults.slice(0, compact ? 5 : 20).map((f) => `
        <div class="list-row" style="cursor:default;">
          <div class="list-row-title mono">${esc(f.fault_code_hex || f.code || data.fault_hex || "")} ${esc(f.title || f.description || "")}</div>
          <div class="list-row-sub">${esc(f.ecu_group || f.ecu || "")}</div>
          ${f.explanation || f.repair_note ? `<div class="list-row-snippet">${esc(f.explanation || f.repair_note)}</div>` : ""}
        </div>
      `).join("");
    }
    if (docs.length) {
      html += `<h3>${esc(L(`Powiązane dokumenty i procedury (${docs.length})`, `Related documents and procedures (${docs.length})`, `Relaterade dokument och procedurer (${docs.length})`))}</h3>`;
      html += docs.slice(0, compact ? 8 : 30).map((d) => renderIstaDocRow(d, false, 170)).join("");
    }
    if (!html) {
      html = `<div class="empty-box"><p>${esc(L(`Brak bezpośrednich dokumentów dla kodu ${data.fault_hex || ""} (dec ${data.fault_decimal ?? ""}). Wyszukaj opis usterki w trybie Instrukcje i procedury.`, `No direct documents for code ${data.fault_hex || ""} (dec ${data.fault_decimal ?? ""}). Search for the fault description in Manuals & Procedures mode.`, `Inga direkta dokument för koden ${data.fault_hex || ""} (dec ${data.fault_decimal ?? ""}). Sök efter felbeskrivningen i läget Manualer och procedurer.`))}</p></div>`;
    }
    return html;
  }

  function buildDocumentHtml(data) {
    if (!data || !data.ok) {
      return `<div class="empty-box"><p>${esc(L(`Nie udało się otworzyć dokumentu: ${data?.error || "błąd odczytu"}.`, `Could not open the document: ${data?.error || "read error"}.`, `Kunde inte öppna dokumentet: ${data?.error || "läsfel"}.`))}</p></div>`;
    }
    const media = (data.exported_media || []).filter((m) => m.url);
    if (!media.length && data.exported_url) {
      media.push({ url: data.exported_url });
    }
    const meta = [
      data.doc_type ? `<span class="tag tag-accent">${esc(data.doc_type)}</span>` : "",
      data.doc_id ? `<span class="tag tag-neutral mono">ID ${esc(data.doc_id)}</span>` : "",
      data.aw_number ? `<span class="tag tag-info mono">AW ${esc(data.aw_number)}</span>` : "",
      data.validity ? `<span class="tag tag-neutral">${esc(data.validity)}</span>` : "",
    ].join(" ");

    const mediaHtml = media.length
      ? `
        <h3>${esc(L(`Ilustracje krok po kroku (${media.length}). Kliknij, aby powiększyć.`, `Step-by-step illustrations (${media.length}). Click to enlarge.`, `Illustrationer steg för steg (${media.length}). Klicka för att förstora.`))}</h3>
        <div class="media-grid">
          ${media.map((m, idx) => `
            <button class="media-item" type="button" data-media-url="${esc(m.url)}" data-media-cap="${esc(data.title || data.doc_id)} (${esc(L(`Ilustracja ${idx + 1}`, `Illustration ${idx + 1}`, `Illustration ${idx + 1}`))})">
              <img src="${esc(m.url)}" alt="${esc(L(`Ilustracja ${idx + 1}`, `Illustration ${idx + 1}`, `Illustration ${idx + 1}`))}" />
              <span class="media-label">${esc(L(`Ilustracja ${idx + 1}`, `Illustration ${idx + 1}`, `Illustration ${idx + 1}`))}</span>
            </button>
          `).join("")}
        </div>
      `
      : "";

    const bodyText = data.text || data.text_content || data.content || "";
    return `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">${meta}</div>
      ${mediaHtml}
      <h3>${esc(L("Treść procedury", "Procedure text", "Procedurtext"))}</h3>
      <div class="prose-doc">${esc(bodyText || L("Dokument nie zawiera warstwy tekstowej. Zobacz ilustracje powyżej.", "This document has no text layer. See the illustrations above.", "Dokumentet saknar textlager. Se illustrationerna ovan."))}</div>
    `;
  }

  async function openIstaDocument(docId, sourceDb = "") {
    const gen = (state.istaViewGen = (state.istaViewGen || 0) + 1);
    $("#svg-controls").classList.add("hidden");
    $("#ista-doc-title").textContent = L(`Wczytywanie ${docId}...`, `Loading ${docId}...`, `Läser in ${docId}...`);
    $("#ista-viewer-body").innerHTML = `<div class="empty-box"><p>${esc(L("Pobieranie dokumentu i eksportowanie ilustracji z ISTA+ SQLite...", "Fetching the document and exporting illustrations from ISTA+ SQLite...", "Hämtar dokumentet och exporterar illustrationer från ISTA+ SQLite..."))}</p></div>`;
    const qs = sourceDb ? `?source_db=${encodeURIComponent(sourceDb)}` : "";
    const data = await fetchJson(`/api/ista/document/${encodeURIComponent(docId)}${qs}`);
    if (gen !== state.istaViewGen) return;
    $("#ista-doc-title").textContent = data.title || L(`Dokument ${docId}`, `Document ${docId}`, `Dokument ${docId}`);
    $("#ista-viewer-body").innerHTML = buildDocumentHtml(data);
    wireMediaClicks($("#ista-viewer-body"));
  }

  function updateSvgTransform() {
    const st = $("#svg-stage");
    if (st) st.style.transform = `translate(${state.svgX}px, ${state.svgY}px) scale(${state.svgScale})`;
  }

  window.addEventListener("mousemove", (e) => {
    if (!state.svgDragging) return;
    if ((e.buttons & 1) === 0) { state.svgDragging = false; return; }
    state.svgX = e.clientX - state.svgDragStart.x;
    state.svgY = e.clientY - state.svgDragStart.y;
    updateSvgTransform();
  });
  window.addEventListener("mouseup", () => { state.svgDragging = false; });

  function initSvgPanZoom() {
    const vp = $("#svg-viewport");
    if (!vp) return;
    vp.addEventListener("wheel", (e) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      state.svgScale = Math.max(0.4, Math.min(8, state.svgScale * (e.deltaY < 0 ? 1.15 : 0.87)));
      updateSvgTransform();
    }, { passive: false });
    vp.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      state.svgDragging = true;
      state.svgDragStart = { x: e.clientX - state.svgX, y: e.clientY - state.svgY };
    });
  }

  $("#btn-svg-zoom-in").addEventListener("click", () => { state.svgScale = Math.min(8, state.svgScale * 1.25); updateSvgTransform(); });
  $("#btn-svg-zoom-out").addEventListener("click", () => { state.svgScale = Math.max(0.4, state.svgScale * 0.8); updateSvgTransform(); });
  $("#btn-svg-reset").addEventListener("click", () => { state.svgScale = 1; state.svgX = 0; state.svgY = 0; updateSvgTransform(); });

  async function openIstaWiring(docId, sourceDb = "") {
    const gen = (state.istaViewGen = (state.istaViewGen || 0) + 1);
    $("#ista-doc-title").textContent = L(`Wczytywanie schematu ${docId}...`, `Loading diagram ${docId}...`, `Läser in schemat ${docId}...`);
    $("#ista-viewer-body").innerHTML = `<div class="empty-box"><p>${esc(L("Eksportowanie schematu elektrycznego SSP...", "Exporting the SSP wiring diagram...", "Exporterar SSP-kopplingsschema..."))}</p></div>`;
    const qs = sourceDb ? `?source_db=${encodeURIComponent(sourceDb)}` : "";
    const data = await fetchJson(`/api/ista/wiring/${encodeURIComponent(docId)}${qs}`);
    if (gen !== state.istaViewGen) return;
    $("#ista-doc-title").textContent = data.title || L(`Schemat ${docId}`, `Diagram ${docId}`, `Schema ${docId}`);
    if (data.ok && data.svg_url) {
      $("#svg-controls").classList.remove("hidden");
      state.svgDragging = false;
      state.svgScale = 1;
      state.svgX = 0;
      state.svgY = 0;
      const allComps = (
        data.components
        || data.component_ids
        || [...(data.control_units || []), ...(data.fuses || []), ...(data.connectors || []), ...(data.splices || [])]
      );
      const comps = allComps.slice(0, 40);
      const hiddenComps = Math.max(0, allComps.length - comps.length);
      $("#ista-viewer-body").innerHTML = `
        <div class="svg-viewport" id="svg-viewport">
          <div class="svg-stage" id="svg-stage">
            <img src="${esc(data.svg_url)}" alt="${esc(L(`Schemat SSP ${docId}`, `SSP diagram ${docId}`, `SSP-schema ${docId}`))}" draggable="false" />
          </div>
        </div>
        ${comps.length ? `<h3>${esc(L("Komponenty na schemacie", "Components in the diagram", "Komponenter i schemat"))}</h3><div style="display:flex;gap:5px;flex-wrap:wrap;">${comps.map((c) => `<span class="tag tag-neutral mono">${esc(c)}</span>`).join("")}${hiddenComps > 0 ? `<span class="tag tag-warn mono">${esc(L(`+${hiddenComps} więcej (łącznie ${allComps.length})`, `+${hiddenComps} more (${allComps.length} total)`, `+${hiddenComps} till (${allComps.length} totalt)`))}</span>` : ""}</div>` : ""}
      `;
      initSvgPanZoom();
    } else {
      $("#svg-controls").classList.add("hidden");
      $("#ista-viewer-body").innerHTML = `<div class="empty-box"><p>${esc(L("Ten wpis nie zawiera warstwy graficznej SVG.", "This entry has no SVG graphics layer.", "Posten saknar SVG-grafiklager."))} ${esc(data.error || "")}</p></div>`;
    }
  }

  /* #6: split fetch from render so a language switch can repaint the ISTA+ panel from the cached
     response (state.istaLast) instead of leaving the previous language on screen until the operator
     re-submits the search. runIstaSearch() fetches and caches; renderIstaSearch() is pure. */
  async function runIstaSearch() {
    const mode = $("#ista-mode").value;
    const q = ($("#ista-query").value || "").trim();
    const model = ($("#ista-model").value || "").trim();
    if (!q) return;

    const gen = (state.istaViewGen = (state.istaViewGen || 0) + 1);
    $("#svg-controls").classList.add("hidden");
    $("#ista-results-list").innerHTML = `<div class="empty-box"><p>${esc(L("Przeszukiwanie lokalnej bazy ISTA+...", "Searching the local ISTA+ database...", "Söker i den lokala ISTA+-databasen..."))}</p></div>`;

    const url = mode === "vin"
      ? `/api/ista/vin/${encodeURIComponent(q)}`
      : mode === "fault"
        ? `/api/ista/fault/${encodeURIComponent(q)}?model=${encodeURIComponent(model)}`
        : mode === "torques"
          ? `/api/ista/torques?q=${encodeURIComponent(q)}&model=${encodeURIComponent(model)}`
          : `/api/ista/search?q=${encodeURIComponent(q)}&info_type=${encodeURIComponent(mode === "wiring" ? "SSP" : "")}&model=${encodeURIComponent(model)}&limit=30`;
    const data = await fetchJson(url);
    if (gen !== state.istaViewGen) return;
    state.istaLast = { mode, q, model, data };
    renderIstaSearch();
  }

  function renderIstaSearch() {
    const cached = state.istaLast;
    if (!cached) return;
    const { mode, q, data } = cached;
    const listEl = $("#ista-results-list");
    const viewerEl = $("#ista-viewer-body");

    if (mode === "vin") {
      const tci = data.type_code_info || {};
      $("#ista-results-count").textContent = data.ok ? "1" : "0";
      listEl.innerHTML = `<button class="list-row selected" type="button"><span class="list-row-title mono">${esc(q.toUpperCase())}</span><span class="list-row-sub">${esc(`${tci.chassis || ""} ${tci.model || data.manufacturer || ""}`.trim())}</span></button>`;
      $("#ista-doc-title").textContent = L(`Dekoder VIN ${q.toUpperCase()}`, `VIN decoder ${q.toUpperCase()}`, `VIN-avkodare ${q.toUpperCase()}`);
      const flat = { ...data, ...tci };
      const rows = Object.entries(flat).filter(([k, v]) => k !== "ok" && v !== null && v !== "" && typeof v !== "object");
      viewerEl.innerHTML = renderKvTable(rows);
      return;
    }

    if (mode === "fault") {
      if (data.ok === false) {
        $("#ista-results-count").textContent = "0";
        listEl.innerHTML = `<div class="empty-box" style="color:var(--danger);"><p>${esc(L(`Błąd wyszukiwania błędu DTC: ${data.error || "nieznany błąd"}`, `DTC fault search failed: ${data.error || "unknown error"}`, `Sökningen efter felkoden misslyckades: ${data.error || "okänt fel"}`))}</p></div>`;
        return;
      }
      const docs = data.related_documents || data.documents || data.results || [];
      $("#ista-results-count").textContent = String(docs.length || (data.fault_matches || []).length);
      listEl.innerHTML = buildFaultHtml(data, false);
      wireDocOpenClicks(listEl);
      $("#ista-doc-title").textContent = L(`Błąd DTC ${q.toUpperCase()}`, `DTC fault ${q.toUpperCase()}`, `Felkod ${q.toUpperCase()}`);
      viewerEl.innerHTML = docs.length
        ? `<div class="empty-box"><p>${esc(L(`Znaleziono ${docs.length} dokumentów. Wybierz wpis po lewej, aby otworzyć instrukcję naprawy i ilustracje.`, `Found ${docs.length} documents. Pick an entry on the left to open the repair manual and illustrations.`, `${docs.length} dokument hittades. Välj en post till vänster för att öppna reparationsanvisningen och illustrationerna.`))}</p></div>`
        : buildFaultHtml(data, false);
      return;
    }

    if (mode === "torques") {
      const isPartial = Boolean(data.partial_ok || data.partial);
      if (data.ok === false && !isPartial) {
        $("#ista-results-count").textContent = "0";
        listEl.innerHTML = `<div class="empty-box" style="color:var(--danger);"><p>${esc(L(`Błąd wyszukiwania specyfikacji: ${data.error || "nieznany błąd"}`, `Specification search failed: ${data.error || "unknown error"}`, `Sökningen efter specifikationer misslyckades: ${data.error || "okänt fel"}`))}</p></div>`;
        return;
      }
      const warnText = (Array.isArray(data.warnings) && data.warnings.length ? data.warnings.join(" | ") : "") || data.error || L("jedna z baz (momenty/płyny) zwróciła błąd", "one of the databases (torques/fluids) returned an error", "en av databaserna (moment/vätskor) returnerade ett fel");
      const partialBanner = isPartial
        ? `<div class="empty-box" style="color:var(--warn,#e0a030);margin-bottom:8px;padding:8px;"><p>${esc(L("Wyniki częściowe:", "Partial results:", "Delvisa resultat:"))} ${esc(warnText)}</p></div>`
        : "";
      const tItems = (Array.isArray(data.torques?.torques) && data.torques.torques.length ? data.torques.torques : null)
        || (Array.isArray(data.torques?.documents) && data.torques.documents.length ? data.torques.documents : null)
        || data.torques?.results || [];
      const fItems = (Array.isArray(data.fluids_and_specs?.specs) && data.fluids_and_specs.specs.length ? data.fluids_and_specs.specs : null)
        || (Array.isArray(data.fluids_and_specs?.results) && data.fluids_and_specs.results.length ? data.fluids_and_specs.results : null)
        || data.fluids_and_specs?.documents || [];
      const all = [...tItems.map((x) => ({ ...x, _cat: L("Moment", "Torque", "Åtdragningsmoment") })), ...fItems.map((x) => ({ ...x, _cat: L("Specyfikacja", "Spec", "Specifikation") }))];
      $("#ista-results-count").textContent = String(all.length);
      if (!all.length) {
        listEl.innerHTML = `${partialBanner}<div class="empty-box"><p>${esc(L(`Brak momentów dokręcania lub płynów dla zapytania "${q}".`, `No tightening torques or fluids for query "${q}".`, `Inga åtdragningsmoment eller vätskor för sökningen "${q}".`))}</p></div>`;
        return;
      }
      listEl.innerHTML = partialBanner + all.map((it) => `
        <button class="list-row" type="button" data-open-doc="${esc(it.doc_id || it.id || "")}" data-open-kind="doc" data-source-db="${esc(it.source_db || "")}">
          <span class="list-row-title"><span class="tag tag-accent">${esc(it._cat)}</span> ${esc(it.title || it.component || it.parameter || it.doc_title || it.doc_id || "")}</span>
          <span class="list-row-sub">${esc((Array.isArray(it.torque_values) ? it.torque_values.join(", ") : it.torque) || it.value || it.snippet || it.validity || "")}</span>
        </button>
      `).join("");
      wireDocOpenClicks(listEl);
      $("#ista-doc-title").textContent = L(`Momenty dokręcania (${q})`, `Tightening torques (${q})`, `Åtdragningsmoment (${q})`);
      viewerEl.innerHTML = `<div class="empty-box"><p>${esc(L("Wybierz wpis po lewej, aby wyświetlić pełny dokument z momentami i ilustracjami.", "Pick an entry on the left to display the full document with torques and illustrations.", "Välj en post till vänster för att visa hela dokumentet med moment och illustrationer."))}</p></div>`;
      return;
    }

    if (data.ok === false || (data._http_status && data._http_status >= 400)) {
      $("#ista-results-count").textContent = "0";
      listEl.innerHTML = `<div class="empty-box" style="color:var(--danger);"><p>${esc(L(`Błąd wyszukiwania w bazie ISTA+: ${data.error || `HTTP ${data._http_status}`}`, `ISTA+ database search failed: ${data.error || `HTTP ${data._http_status}`}`, `Sökningen i ISTA+-databasen misslyckades: ${data.error || `HTTP ${data._http_status}`}`))}</p></div>`;
      return;
    }
    const rows = data.results || data.documents || data.matches || [];
    $("#ista-results-count").textContent = String(rows.length);
    if (!rows.length) {
      listEl.innerHTML = `<div class="empty-box"><p>${esc(L(`Brak dokumentów dla zapytania "${q}".`, `No documents for query "${q}".`, `Inga dokument för sökningen "${q}".`))}</p></div>`;
      return;
    }
    listEl.innerHTML = rows.map((d) => renderIstaDocRow(d, mode === "wiring", 140)).join("");
    wireDocOpenClicks(listEl);
  }

  $("#ista-search-form").addEventListener("submit", (e) => { e.preventDefault(); runIstaSearch(); });
  $$("[data-ista-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("#ista-mode").value = btn.dataset.istaM;
      $("#ista-query").value = btn.dataset.istaQ;
      runIstaSearch();
    });
  });

  // ------------------------------------------------------------------------
  // VIEW 3: PRECISION INSTRUMENTS & MULTI-SERIES CANVAS CHARTS
  // ------------------------------------------------------------------------
  const INSTRUMENTS = {
    "inst-rpm":   { label: "Obroty silnika", labelEn: "Engine RPM",   labelSv: "Motorvarvtal", unit: "rpm",  min: 0,    max: 7500, warn: 6000, danger: 6700, cls: "" },
    "inst-speed": { label: "Prędkość",       labelEn: "Speed",        labelSv: "Hastighet",    unit: "km/h", min: 0,    max: 280,  warn: 220,  danger: 260,  cls: "zone-cyan" },
    "inst-boost": { label: "Doładowanie",    labelEn: "Boost",        labelSv: "Laddtryck",    unit: "bar",  min: -0.8, max: 2.2,  warn: 1.7,  danger: 2.0,  cls: "" },
    "inst-volt":  { label: "Napięcie KL30",  labelEn: "KL30 Voltage", labelSv: "KL30-spänning",unit: "V",    min: 10.0, max: 15.5, warnLow: 12.2, dangerLow: 11.8, cls: "zone-ok" },
    "inst-temp":  { label: "Temp. oleju",    labelEn: "Oil Temp",     labelSv: "Oljetemp.",    unit: "°C",   min: 40,   max: 140,  warn: 115,  danger: 128,  cls: "zone-warn" },
  };

  function initInstruments() {
    Object.entries(INSTRUMENTS).forEach(([id, cfg]) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.innerHTML = `
        <div class="inst-head">
          <span>${esc(L(cfg.label, cfg.labelEn, cfg.labelSv))}</span>
          <span class="mono" id="status-${id}" style="font-size:11.5px;color:var(--fg-muted);">OK</span>
        </div>
        <div class="inst-reading">
          <span class="inst-num mono" id="val-${id}">0</span>
          <span class="inst-unit">${esc(cfg.unit)}</span>
        </div>
        <div class="inst-bar-track">
          <div class="inst-bar-fill ${cfg.cls}" id="bar-${id}"></div>
        </div>
        <div class="inst-scale mono">
          <span>${cfg.min}</span>
          <span>${cfg.max} ${esc(cfg.unit)}</span>
        </div>
      `;
    });
  }

  function updateInstrument(id, val, min, max, decimals = 0) {
    const cfg = INSTRUMENTS[id];
    const numEl = document.getElementById(`val-${id}`);
    const barEl = document.getElementById(`bar-${id}`);
    const stEl = document.getElementById(`status-${id}`);
    if (!cfg || !numEl || !barEl) return;
    if (val == null || Number.isNaN(Number(val))) {
      numEl.textContent = L("brak", "N/A", "–");
      barEl.style.width = "0%";
      if (stEl) stEl.textContent = L("brak", "N/A", "–");
      return;
    }
    const n = Number(val);
    const pct = Math.max(0, Math.min(100, ((n - min) / (max - min)) * 100));
    numEl.textContent = decimals > 0 ? n.toFixed(decimals) : String(Math.round(n));
    barEl.style.width = `${pct.toFixed(1)}%`;

    let zone = cfg.cls;
    let stText = "OK";
    if (cfg.danger != null && n >= cfg.danger) { zone = "zone-danger"; stText = L("WYSOKIE", "HIGH", "HÖGT"); }
    else if (cfg.warn != null && n >= cfg.warn) { zone = "zone-warn"; stText = L("UWAGA", "CAUTION", "VARNING"); }
    else if (cfg.dangerLow != null && n <= cfg.dangerLow) { zone = "zone-danger"; stText = L("NISKIE", "LOW", "LÅGT"); }
    else if (cfg.warnLow != null && n <= cfg.warnLow) { zone = "zone-warn"; stText = L("UWAGA", "CAUTION", "VARNING"); }

    barEl.className = `inst-bar-fill ${zone}`;
    if (stEl) stEl.textContent = stText;
  }

  initInstruments();

  function pushTelemetryPoint(pt) {
    state.samples.push(pt);
    if (state.samples.length > 120) state.samples.shift();

    updateInstrument("inst-rpm", pt.rpm, 0, 7500, 0);
    updateInstrument("inst-speed", pt.speed, 0, 280, 0);
    updateInstrument("inst-boost", pt.boost, -0.8, 2.2, 2);
    updateInstrument("inst-volt", pt.volt, 10.0, 15.5, 2);
    updateInstrument("inst-temp", pt.oil, 40, 140, 0);

    if (pt.rpm != null && (state.peaks.rpm == null || pt.rpm > state.peaks.rpm)) state.peaks.rpm = pt.rpm;
    if (pt.speed != null && (state.peaks.speed == null || pt.speed > state.peaks.speed)) state.peaks.speed = pt.speed;
    if (pt.boost != null && (state.peaks.boost == null || pt.boost > state.peaks.boost)) state.peaks.boost = pt.boost;
    if (pt.oil != null && (state.peaks.oil == null || pt.oil > state.peaks.oil)) state.peaks.oil = pt.oil;
    if (pt.volt != null && pt.volt > 5 && (state.peaks.minVolt == null || pt.volt < state.peaks.minVolt)) state.peaks.minVolt = pt.volt;

    if (pt.speed != null) {
      if (pt.speed <= 1) {
        state.zero100StartTs = null;
        state.zero100Armed = true;
      } else if (state.zero100Armed && pt.speed > 3 && pt.speed < 100 && state.zero100StartTs == null) {
        state.zero100StartTs = pt.ts;
      } else if (pt.speed >= 100 && state.zero100StartTs != null) {
        const dt = pt.ts - state.zero100StartTs;
        if (dt > 1.5 && dt < 30 && (state.peaks.zero100 == null || dt < state.peaks.zero100)) state.peaks.zero100 = dt;
        state.zero100StartTs = null;
        state.zero100Armed = false;
      }
    }

    renderPeaks();
    renderSampleMeta();

    drawAllCharts();
  }

  function drawChart(canvasId, seriesList) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.floor(rect.width || 560));
    const h = 230;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Subtle horizontal gridlines with axis ticks
    ctx.strokeStyle = cssVar("--border", "#1e1c30");
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    for (let i = 1; i <= 4; i++) {
      const y = Math.round((h / 5) * i) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const pts = state.samples;
    if (pts.length < 2) {
      ctx.fillStyle = cssVar("--fg-muted", "#948db3");
      ctx.font = '13px "IBM Plex Sans", sans-serif';
      ctx.fillText(L("Oczekiwanie na próbki telemetrii (uruchom odczyt lub symulację biurkową).", "Waiting for telemetry samples (start polling or desk simulation).", "Väntar på telemetriprover (starta en avläsning eller skrivbordssimuleringen).") , 16, h / 2);
      return;
    }

    const padX = 14;
    const padY = 16;
    const plotW = w - padX * 2 - 74; // space on right for direct current value readout
    const plotH = h - padY * 2;

    seriesList.forEach((s, sIdx) => {
      const hasAny = pts.some((p) => p[s.key] != null);
      if (!hasAny) return;

      // Break chart line across null gaps instead of interpolating across missing samples (#145)
      ctx.beginPath();
      ctx.setLineDash(s.dash || []);
      let inSegment = false;
      const tMin = Number(pts[0]?.ts || 0);
      const tMax = Number(pts[pts.length - 1]?.ts || 0);
      const tSpan = tMax - tMin;
      pts.forEach((p, idx) => {
        const v = p[s.key];
        if (v == null) {
          inSegment = false;
          return;
        }
        const frac = (tSpan > 0.001 && Number.isFinite(Number(p.ts)))
          ? Math.max(0, Math.min(1, (Number(p.ts) - tMin) / tSpan))
          : (idx / Math.max(1, pts.length - 1));
        const x = padX + frac * plotW;
        const norm = Math.max(0, Math.min(1, (v - s.min) / (s.max - s.min)));
        const y = padY + plotH * (1 - norm);
        if (!inSegment) {
          ctx.moveTo(x, y);
          inSegment = true;
        } else {
          ctx.lineTo(x, y);
        }
      });
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.setLineDash([]);

      // Direct numeric readout on right margin: show "brak" if latest sample is null (#145)
      const latestVal = pts[pts.length - 1][s.key];
      ctx.fillStyle = s.color;
      ctx.font = '600 11.5px "IBM Plex Mono", monospace';
      if (latestVal == null) {
        ctx.fillText("brak", padX + plotW + 8, padY + 14 + sIdx * 20);
      } else {
        const formatted = s.decimals ? Number(latestVal).toFixed(s.decimals) : String(Math.round(Number(latestVal)));
        ctx.fillText(`${formatted} ${s.unit}`, padX + plotW + 8, padY + 14 + sIdx * 20);
      }
    });
  }

  // Chart colours follow the active theme (Appearance panel); the fallbacks are the default look.
  function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }

  function drawAllCharts() {
    const cMain = cssVar("--chart-rpm", "") || cssVar("--accent-hi", "#a78bfa");
    const cInfo = cssVar("--cyan", "#38bdf8");
    drawChart("chart-speed-rpm", [
      { key: "rpm",   min: 0, max: 7500, color: cMain, unit: "rpm",  dash: [] },
      { key: "speed", min: 0, max: 280,  color: cInfo, unit: "km/h", dash: [6, 4] },
    ]);
    drawChart("chart-boost-temp", [
      { key: "boost",   min: -0.8, max: 2.2, color: cMain, unit: "bar", decimals: 2, dash: [] },
      { key: "oil",     min: 40,   max: 140, color: cssVar("--warn", "#fbbf24"), unit: "°C",  decimals: 0, dash: [6, 4] },
      { key: "coolant", min: 40,   max: 140, color: cssVar("--ok", "#34d399"), unit: "°C",  decimals: 0, dash: [2, 3] },
    ]);
  }
  window.addEventListener("resize", drawAllCharts);

  /* #6: the preset <select> is rebuilt from the cached response rather than refetched, so switching
     language relabels the optgroups and options without another round-trip, and the operator's current
     selection survives. Previously this ran once from boot() and its labels were permanently Polish. */
  function renderTelemetryPresets() {
    const data = state.presets;
    if (!data || !data.ok) return;
    const sel = $("#gauge-preset");
    const prevValue = sel.value;
    sel.innerHTML = "";
    const addGroup = (label, mapObj) => {
      if (!mapObj || !Object.keys(mapObj).length) return;
      const og = document.createElement("optgroup");
      og.label = label;
      Object.entries(mapObj).forEach(([k, v]) => {
        const opt = document.createElement("option");
        opt.value = k;
        const name = L(v.name, v.name_en || v.name, v.name_sv || v.name_en || v.name) || "";
        const desc = L(v.description, v.description_en || v.description, v.description_sv || v.description_en || v.description) || "";
        opt.textContent = name || `${k} (${desc.slice(0, 52)})`;
        if (desc) opt.title = desc;
        og.appendChild(opt);
      });
      sel.appendChild(og);
    };
    addGroup(L("Zestawy szybkich wskaźników (Read-Only)", "Fast gauge sets (Read-Only)", "Snabba mätaruppsättningar (skrivskyddade)"), data.gauge_presets);
    addGroup(L("Presety EDIABAS mostka", "Bridge EDIABAS presets", "Bryggans EDIABAS-förval"), data.bridge_presets);
    if (prevValue && Array.from(sel.options).some((o) => o.value === prevValue)) sel.value = prevValue;
  }

  async function loadTelemetryPresets() {
    const data = await fetchJson("/api/telemetry/presets");
    if (!data.ok) return;
    state.presets = data;
    renderTelemetryPresets();
  }

  function stopDemoMode() {
    if (state.demoTimer) {
      clearInterval(state.demoTimer);
      state.demoTimer = null;
      $("#btn-gauge-demo").textContent = L("Symulacja biurkowa", "Desk Simulation", "Skrivbordssimulering");
    }
  }

  function resetTelemetryBuffer(newMode, force = false) {
    if (force || (state.telemetryMode && state.telemetryMode !== newMode)) {
      state.samples = [];
      resetPeaks();
      renderSampleMeta();
      drawAllCharts();
    }
    state.telemetryMode = newMode;
  }

  function toggleDemoMode() {
    if (state.demoTimer) {
      stopDemoMode();
      return;
    }
    stopLivePolling();
    resetTelemetryBuffer("demo");
    state.demoTick = 0;
    $("#btn-gauge-demo").textContent = L("Zatrzymaj symulację", "Stop Simulation", "Stoppa simulering");
    state.demoTimer = setInterval(() => {
      state.demoTick += 1;
      const t = state.demoTick;
      const phase = t % 85;
      let speed = 0;
      let rpm = 780;
      let boost = -0.55;
      let gear = "D1";
      if (phase < 8) {
        speed = 0; rpm = 780 + Math.sin(phase) * 18; boost = -0.55; gear = "N";
      } else if (phase < 24) {
        const p = (phase - 8) / 16;
        speed = p * 58; rpm = 1800 + p * 4900; boost = 0.25 + p * 1.4; gear = "D1";
      } else if (phase < 42) {
        const p = (phase - 24) / 18;
        speed = 58 + p * 54; rpm = 4100 + p * 2700; boost = 1.1 + p * 0.62; gear = "D2";
      } else if (phase < 62) {
        const p = (phase - 42) / 20;
        speed = 112 + p * 58; rpm = 4500 + p * 2150; boost = 1.2 + Math.sin(p * 3) * 0.35; gear = "D3";
      } else {
        const p = (phase - 62) / 23;
        speed = Math.max(0, 170 * (1 - p)); rpm = Math.max(810, 4800 * (1 - p * 0.8)); boost = -0.62; gear = p > 0.7 ? "D2" : "D4";
      }
      const oil = 94 + Math.min(18, speed * 0.08 + Math.sin(t / 12) * 1.5);
      const coolant = 89 + Math.sin(t / 15) * 1.6;
      const volt = 14.26 + Math.sin(t / 7) * 0.12;
      pushTelemetryPoint({ ts: Date.now() / 1000, rpm, speed, boost, volt, oil, coolant });

      /* #6: the row LABELS are localized, so the closure must rebuild them from the raw values at
         call time rather than capture already-translated strings. Otherwise a language switch after
         the simulation is stopped would repaint the table with the previous language's labels. */
      state.lastEdiabasScalars = null;
      state.lastRawReadingRows = () => [
        [L("Źródło", "Source", "Källa"), L("Symulacja biurkowa (0 pakietów na magistrali)", "Desk Simulation (0 bus packets)", "Skrivbordssimulering (0 paket på bussen)")],
        [L("Bieg (ZF 8HP)", "Gear (ZF 8HP)", "Växel (ZF 8HP)"), gear],
        [L("Obroty silnika", "Engine RPM", "Motorvarvtal"), `${Math.round(rpm)} rpm`],
        [L("Prędkość", "Speed", "Hastighet"), `${Math.round(speed)} km/h`],
        [L("Doładowanie", "Boost Pressure", "Laddtryck"), `${boost.toFixed(2)} bar`],
        [L("Temperatura oleju / cieczy", "Oil / Coolant Temp", "Olje-/kylvätsketemp."), `${oil.toFixed(1)} °C / ${coolant.toFixed(1)} °C`],
        [L("Napięcie KL30", "KL30 Voltage", "KL30-spänning"), `${volt.toFixed(2)} V`],
      ];
      $("#raw-readings-grid").innerHTML = renderKvTable(state.lastRawReadingRows());
    }, 220);
  }

  /* #6: extracted so applyUiLang() can repaint the last EDIABAS sample table (its three column
     headers and the per-row "no value" marker are localized) without waiting for the next poll —
     which never arrives once polling is stopped or in Observer mode. */
  function renderEdiabasSampleTable() {
    const sc = state.lastEdiabasScalars;
    if (!sc) return;
    $("#raw-readings-grid").innerHTML = `
      <table class="grid-table">
        <thead><tr><th>${esc(L("Parametr", "Parameter", "Parameter"))}</th><th>${esc(L("Klucz EDIABAS", "EDIABAS key", "EDIABAS-nyckel"))}</th><th>${esc(L("Wartość", "Value", "Värde"))}</th></tr></thead>
        <tbody>
          ${Object.entries(sc).map(([label, obj]) => {
            const hasVal = obj?.ok && obj.value != null;
            const dispVal = hasVal
              ? (typeof obj.value === "number" ? `${obj.value.toFixed(2)} ${esc(obj.unit || "")}` : `${esc(String(obj.value))} ${esc(obj.unit || "")}`)
              : esc(obj?.error || L("brak", "N/A", "–"));
            return `
            <tr>
              <td>${esc(label)}</td>
              <td class="mono" style="color:var(--fg-muted);">${esc(obj?.key || "")}</td>
              <td class="mono">${dispVal}</td>
            </tr>`;
          }).join("")}
        </tbody>
      </table>
    `;
  }

  async function pollLiveOnce(expectedGen) {
    const myGen = expectedGen ?? (state.pollingGen || 0);
    if (!state.pollingActive || myGen !== state.pollingGen) return;
    if (state.pollingInFlight && state.pollingInFlightGen === myGen) return;
    state.pollingInFlight = true;
    state.pollingInFlightGen = myGen;
    let ac = null;
    let pollStartMs = null;
    try {
      if (state.latest?.shield && !state.latest.shield.live_polling_allowed) {
        state.pollingYielded = true;
        // Same banner as the snapshot path above; it must pick the arm, not hardcode reason_pl (#9).
        $("#yield-banner-text").textContent = pickNarration(
          state.latest.shield.reason_pl || "Odczyt live wstrzymany. AI przejęło magistralę.",
          state.latest.shield.reason_en || "Live read paused. AI acquired the vehicle bus.",
          state.latest.shield.reason_sv || "Live-avläsningen är pausad. AI har tagit över bussen.",
        );
        $("#yield-banner").classList.remove("hidden");
        return;
      }
      pollStartMs = Date.now();
      const preset = $("#gauge-preset").value || "cockpit_sport_gauges";
      ac = new AbortController();
      state.pollingAbort = ac;
      const data = await fetchJson("/api/live/sample", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset }),
        signal: ac.signal,
      });
      if (ac.signal.aborted || !state.pollingActive || myGen !== state.pollingGen) return;
      if (data._http_status === 409 || data.error_code === "ERR_AI_PRIORITY_YIELD") {
        state.pollingYielded = true;
        $("#yield-banner-text").textContent = pickNarration(data.error, data.error_en, data.error_sv) || L("AI przejęło magistralę. Odczyt live wstrzymany.", "AI acquired the vehicle bus. Live read paused.", "AI har tagit över bussen. Live-avläsningen är pausad.");
        $("#yield-banner").classList.remove("hidden");
        return;
      }
      if (!data.ok) {
        // Clear current live gauge displays so stale values never masquerade as live readings after error (#288)
        updateInstrument("inst-rpm", null, 0, 7500, 0);
        updateInstrument("inst-speed", null, 0, 280, 0);
        updateInstrument("inst-boost", null, -0.8, 2.2, 2);
        updateInstrument("inst-volt", null, 10.0, 15.5, 2);
        updateInstrument("inst-temp", null, 40, 140, 0);
        $("#raw-readings-grid").innerHTML = `<div class="empty-box" style="color:var(--danger);"><p>${esc(pickNarration(data.error, data.error_en, data.error_sv) || L("Błąd odczytu EDIABAS.", "EDIABAS read error.", "EDIABAS-läsfel."))}</p></div>`;
        if (data.bus_latched_unresolved) stopLivePolling();
        return;
      }
      state.pollingYielded = false;
      $("#yield-banner").classList.add("hidden");

      const sc = data.scalars || {};
      const findObjFiltered = (hints, excludeHints = []) => {
        for (const h of hints) {
          for (const [k, obj] of Object.entries(sc)) {
            const kl = k.toLowerCase();
            const keyL = String(obj?.key || "").toLowerCase();
            if (excludeHints.some((ex) => kl.includes(ex) || keyL.includes(ex))) continue;
            if (
              kl.includes(h) &&
              obj?.ok &&
              obj.value != null &&
              typeof obj.value !== "boolean" &&
              String(obj.value).trim() !== "" &&
              Number.isFinite(Number(obj.value))
            ) return obj;
          }
        }
        return null;
      };
      // Prefer explicit KL30/UBATT before generic IBS, excluding recharge/HV channels (#286)
      const kl30Obj = findObjFiltered(
        ["kl30", "klemme_30", "klemme30", "ubatt", "u_batt", "volt", "spannung", "ibs"],
        ["hv", "hochvolt", "traction", "traktion", "sme", "eme", "cell", "zell", "pack", "recharge", "charge", "lade", "soc", "soh"],
      );
      const kl30Val = (kl30Obj && Number(kl30Obj.value) <= 30.0) ? Number(kl30Obj.value) : null;
      // Engine oil temperature only (exclude ATF, gearbox, and oil pressure, #17, #283)
      const engineOilObj = findObjFiltered(
        ["oil_c", "oil_temp", "oel_temp", "itoel", "oil", "oel"],
        ["atf", "getriebe", "trans", "gear", "egs", "press", "druck", "level", "stand", "qual"],
      );
      const engineOilVal = engineOilObj ? Number(engineOilObj.value) : null;
      // Engine RPM only (exclude gearbox input/output/turbine RPM, #282)
      const rpmObj = findObjFiltered(
        ["engine_rpm", "inmot", "rpm", "drehzahl"],
        ["input", "output", "io_", "gear", "trans", "atf", "turb", "wheel", "rad", "abtrieb", "einausgang"],
      );
      const rpmVal = rpmObj ? Number(rpmObj.value) : null;
      // Vehicle speed only (exclude individual wheel speeds, #284) + unit normalization m/s -> km/h (#285)
      const speedObj = findObjFiltered(
        ["v_fzg", "vehicle_speed", "speed", "geschw"],
        ["wheel", "rad", "fl", "fr", "rl", "rr", "fan", "luefter"],
      );
      let speedKmh = null;
      if (speedObj) {
        const rawSpd = Number(speedObj.value);
        const uSpd = String(speedObj.unit || "").trim().toLowerCase();
        speedKmh = (uSpd === "m/s" || uSpd === "mps") ? rawSpd * 3.6 : (uSpd === "mph" ? rawSpd * 1.60934 : rawSpd);
      }
      // Actual boost only (exclude boost_target / soll, #281) + unit normalization kPa/hPa/mbar -> bar (#285)
      const boostObj = findObjFiltered(
        ["boost_actual", "boost", "lade"],
        ["target", "soll", "setpoint", "desired", "wunsch", "req"],
      );
      let boostBar = null;
      if (boostObj) {
        const rawB = Number(boostObj.value);
        const uB = String(boostObj.unit || "").trim().toLowerCase();
        const kB = String(boostObj.key || "").trim().toUpperCase();
        if (uB === "hpa" || uB === "mbar") {
          boostBar = (kB.includes("LADEDRUCK") || kB.includes("ABS"))
            ? (rawB - 1013.25) / 1000.0
            : rawB / 1000.0;
        } else if (uB === "kpa") {
          boostBar = (kB.includes("LADEDRUCK") || kB.includes("ABS"))
            ? (rawB - 101.325) / 100.0
            : rawB / 100.0;
        } else if (uB === "psi") {
          boostBar = rawB * 0.0689476;
        } else {
          boostBar = rawB;
        }
      }
      const coolantObj = findObjFiltered(["coolant", "itkum", "kuehl"], ["press", "druck", "level", "pump"]);
      const coolantVal = coolantObj ? Number(coolantObj.value) : null;
      // Preserve all extra scalar channels in point for dynamic CSV export (#294)
      const extraScalars = {};
      for (const [k, obj] of Object.entries(sc)) {
        if (obj?.ok && obj.value != null) extraScalars[k] = obj.value;
      }
      pushTelemetryPoint({
        ts: data.ts || Date.now() / 1000,
        rpm: rpmVal,
        speed: speedKmh,
        boost: boostBar,
        volt: kl30Val,
        oil: engineOilVal,
        coolant: coolantVal,
        extras: extraScalars,
      });

      state.lastEdiabasScalars = sc;
      renderEdiabasSampleTable();
    } finally {
      if (state.pollingInFlightGen === myGen) {
        state.pollingInFlight = false;
      }
      if (ac && state.pollingAbort === ac) {
        state.pollingAbort = null;
      }
      if (state.pollingActive && myGen === state.pollingGen && (!ac || !ac.signal.aborted)) {
        const intervalMs = Math.max(400, Number($("#gauge-interval").value || 1000));
        const elapsedMs = typeof pollStartMs === "number" ? (Date.now() - pollStartMs) : 0;
        const delayMs = Math.max(50, intervalMs - elapsedMs);
        state.pollingTimer = setTimeout(() => pollLiveOnce(myGen), delayMs);
      }
    }
  }

  function startLivePolling() {
    stopDemoMode();
    stopLivePolling();
    resetTelemetryBuffer("live");
    setMode("live");
    state.pollingGen = (state.pollingGen || 0) + 1;
    state.pollingActive = true;
    $("#btn-gauge-start").classList.add("hidden");
    $("#btn-gauge-stop").classList.remove("hidden");
    pollLiveOnce(state.pollingGen);
  }

  function stopLivePolling() {
    state.pollingGen = (state.pollingGen || 0) + 1;
    state.pollingActive = false;
    state.pollingYielded = false;
    if (state.pollingTimer) {
      clearTimeout(state.pollingTimer);
      state.pollingTimer = null;
    }
    if (state.pollingAbort) {
      try { state.pollingAbort.abort(); } catch (_) {}
      state.pollingAbort = null;
    }
    $("#btn-gauge-start").classList.remove("hidden");
    $("#btn-gauge-stop").classList.add("hidden");
    $("#yield-banner").classList.add("hidden");
  }

  $("#btn-gauge-start").addEventListener("click", startLivePolling);
  $("#btn-gauge-stop").addEventListener("click", stopLivePolling);
  $("#btn-gauge-demo").addEventListener("click", toggleDemoMode);
  $("#btn-gauge-reset").addEventListener("click", () => {
    // Reset ONLY peak statistics; keep sample history intact for chart & CSV export (#293)
    resetPeaks();
  });
  $("#btn-gauge-csv").addEventListener("click", () => {
    if (!state.samples.length) return;
    const baseCols = ["timestamp", "rpm", "speed_kmh", "boost_bar", "voltage_v", "oil_c", "coolant_c"];
    const extraKeys = [];
    const seenExtra = new Set(baseCols);
    state.samples.forEach((p) => {
      if (p && p.extras && typeof p.extras === "object") {
        Object.keys(p.extras).forEach((k) => {
          if (!seenExtra.has(k)) { seenExtra.add(k); extraKeys.push(k); }
        });
      }
    });
    const csvCell = (v) => {
      if (v == null) return "";
      const s = String(v);
      return (s.includes(",") || s.includes('"') || s.includes("\n")) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = [...baseCols, ...extraKeys].map(csvCell).join(",") + "\n";
    const rows = state.samples.map((p) => {
      const baseVals = [p.ts, p.rpm ?? "", p.speed ?? "", p.boost ?? "", p.volt ?? "", p.oil ?? "", p.coolant ?? ""];
      const extVals = extraKeys.map((k) => (p.extras && p.extras[k] != null ? p.extras[k] : ""));
      return [...baseVals, ...extVals].map(csvCell).join(",");
    }).join("\n");
    const blob = new Blob([header + rows], { type: "text/csv;charset=utf-8" });
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = `bmw_bridge_telemetry_${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
  });

  // ------------------------------------------------------------------------
  // VIEW 4: E-SYS OFFLINE EXPLORER
  // ------------------------------------------------------------------------
  async function loadEsysOverview() {
    const gen = (state.esysOverviewGen = (state.esysOverviewGen || 0) + 1);
    const data = await fetchJson("/api/esys/overview");
    if (gen !== state.esysOverviewGen) return;
    if (!data.ok) return;
    state.esysLoaded = true;
    state.esysData = data;
    renderSvtTree(data.latest_svt);
    renderCheatSheets(data.cheatsheets);
    renderOcm(data.opencafdmap);
    renderFilesList(data.backups || [], data.exports || []);
    renderDictionaries(data.dictionaries || {}, "");
  }

  function renderSvtTree(svt) {
    const el = $("#svt-tree-container");
    if (!svt || !svt.ecus || !svt.ecus.length) {
      $("#svt-source").textContent = L("Brak pliku SVT", "No SVT file", "Ingen SVT-fil");
      el.innerHTML = `<div class="empty-box"><p>${esc(L("Wykonaj kopię zapasową pojazdu przez MCP (vehicle_snapshot_backup), aby wyświetlić drzewo modułów SVT.", "Take a vehicle backup via MCP (vehicle_snapshot_backup) to display the SVT module tree.", "Säkerhetskopiera bilen via MCP (vehicle_snapshot_backup) för att visa SVT-trädet med styrdon."))}</p></div>`;
      return;
    }
    $("#svt-source").textContent = svt.source || "SVT XML";
    el.innerHTML = `
      <div class="table-scroll">
        <table class="grid-table">
          <thead><tr><th>${esc(L("Adres", "Address", "Adress"))}</th><th>${esc(L("Sterownik", "Control unit", "Styrdon"))}</th><th>${esc(L("Opis", "Description", "Beskrivning"))}</th><th>${esc(L("Pliki SWE / CAFD", "SWE / CAFD files", "SWE-/CAFD-filer"))}</th></tr></thead>
          <tbody>
            ${svt.ecus.map((e) => {
              const allSwes = e.swes || e.standard_svk || [];
              const hiddenCount = Math.max(0, allSwes.length - 8);
              const sweHtml = allSwes.slice(0, 8).map((s) => `<span class="tag tag-neutral" style="margin:1px;">${esc(typeof s === "string" ? s : `${s.process_class || ""}_${s.id || ""}`)}</span>`).join(" ")
                + (hiddenCount > 0 ? ` <span class="tag tag-warn" style="margin:1px;">${esc(L(`+${hiddenCount} więcej`, `+${hiddenCount} more`, `+${hiddenCount} till`))}</span>` : "");
              return `
              <tr>
                <td class="mono" style="color:var(--accent-hi);font-weight:600;">${esc(e.diag_hex || e.diag_addr_hex || e.diag_address || "")}</td>
                <td style="font-weight:600;">${esc(e.base_variant || e.name || "")}</td>
                <td>${esc(e.description || "")}</td>
                <td class="mono" style="font-size:11.5px;">${sweHtml}</td>
              </tr>
            `;
            }).join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderCheatSheets(cs) {
    const el = $("#cs-list-container");
    if (cs && cs.ok === false) {
      el.innerHTML = `<div class="empty-box" style="color:var(--danger);"><p>${esc(L(`Błąd wyszukiwania Cheat Sheets: ${cs.error || "niepoprawny filtr"}`, `Cheat Sheet search failed: ${cs.error || "invalid filter"}`, `Sökningen i cheat sheets misslyckades: ${cs.error || "ogiltigt filter"}`))}</p></div>`;
      return;
    }
    const entries = cs?.entries || cs?.matches || [];
    if (!entries.length) {
      el.innerHTML = `<div class="empty-box"><p>${esc(L("Brak pasujących wpisów w plikach Cheat Sheets XML.", "No matching entries in the Cheat Sheet XML files.", "Inga matchande poster i cheat sheet-XML-filerna."))}</p></div>`;
      return;
    }
    el.innerHTML = `
      <table class="grid-table">
        <thead><tr><th>${esc(L("ECU i CAFD", "ECU & CAFD", "Styrdon och CAFD"))}</th><th>${esc(L("Opis kodowania", "Coding Description", "Kodningsbeskrivning"))}</th><th>${esc(L("Źródło", "Source", "Källa"))}</th><th>${esc(L("Parametry FDL", "FDL Parameters", "FDL-parametrar"))}</th></tr></thead>
        <tbody>
          ${entries.slice(0, 150).map((e) => `
            <tr>
              <td class="mono"><span class="tag tag-accent">${esc(e.ecu_name || e.ecu || "ECU")}</span>${e.incomplete ? ` <span class="tag tag-warn" title="${esc(L(`Pominięto ${e.skipped_functions_count || 1} funkcji`, `Skipped ${e.skipped_functions_count || 1} functions`, `${e.skipped_functions_count || 1} funktioner hoppades över`))}">${esc(L("Niepełny", "Incomplete", "Ofullständig"))}</span>` : ""}<div style="font-size:11.5px;color:var(--fg-muted);margin-top:3px;">${esc(e.cafd_id || e.caf_id || "")}</div></td>
              <td style="font-weight:500;">${esc(e.description || e.name || "")}</td>
              <td style="font-size:12px;color:var(--fg-secondary);">${esc(e.author || "")}<div class="mono" style="font-size:11px;color:var(--fg-muted);">${esc(e.source_file || e.file || "")}</div></td>
              <td class="mono" style="font-size:11.5px;">${(e.patches || []).slice(0, 4).map((p) => `${esc(p.function_name || p.function || p.did_hex || "")} = ${esc(p.option_name || p.value_hex || p.value || "")}`).join("<br/>")}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    `;
  }

  $("#cs-search-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const gen = ++state.csSearchGen;
    const q = ($("#cs-query").value || "").trim();
    const caf = ($("#cs-caf").value || "").trim();
    const res = await fetchJson(`/api/esys/cheatsheets?q=${encodeURIComponent(q)}&caf_id=${encodeURIComponent(caf)}&limit=150`);
    if (gen !== state.csSearchGen) return;
    renderCheatSheets(res);
  });

  function renderOcm(ocm) {
    const sum = ocm?.summary || {};
    const custom = ocm?.custom_names?.entries || [];
    $("#ocm-badge").textContent = sum.available ? L("Aktywny", "Active", "Aktiv") : L("Brak bazy", "No database", "Ingen databas");
    $("#ocm-summary-grid").innerHTML = [
      [L("Tabele CAFD", "CAFD tables", "CAFD-tabeller"), sum.cafd_files_count ?? sum.cafd_tables ?? ((sum.bmw_untrimmed_cafds == null && sum.transferred_cafds == null) ? L("brak", "N/A", "–") : (sum.bmw_untrimmed_cafds || 0) + (sum.transferred_cafds || 0))],
      [L("Kody SA (VO)", "SA codes (VO)", "SA-koder (VO)"), sum.sa_codes_count ?? sum.sa_titles_count ?? 0],
      ["TypeKeys", sum.typekeys_count ?? 0],
      [L("Własne wpisy RE", "Custom RE entries", "Egna RE-poster"), ocm?.custom_names?.total_custom_entries ?? custom.length],
    ].map(([k, v]) => `<div class="sum-item"><span>${esc(k)}</span><strong class="mono">${esc(v)}</strong></div>`).join("");

    if (!custom.length) {
      $("#ocm-custom-table").innerHTML = `<div class="empty-box"><p>${esc(L('Plik my_names.tsv nie zawiera jeszcze własnych definicji. Wpisy zapisane przez AI (esys_cafd_inspect_search mode="save_name") pojawią się tutaj automatycznie.', 'my_names.tsv has no custom definitions yet. Entries saved by the AI (esys_cafd_inspect_search mode="save_name") will appear here automatically.', 'my_names.tsv har inga egna definitioner än. Poster som AI:n sparar (esys_cafd_inspect_search mode="save_name") visas här automatiskt.'))}</p></div>`;
    } else {
      $("#ocm-custom-table").innerHTML = `
        <table class="grid-table">
          <thead><tr><th>CAFD</th><th>DID / Mask</th><th>${esc(L("Nazwa funkcji", "Function name", "Funktionsnamn"))}</th><th>Status</th><th>${esc(L("Komentarz", "Comment", "Kommentar"))}</th></tr></thead>
          <tbody>
            ${custom.map((r) => `
              <tr>
                <td class="mono">${esc(r.cafd_id || r.caf_id || "")}</td>
                <td class="mono">${esc(r.did_hex || r.did || "")} / ${esc(r.mask || "")}</td>
                <td class="mono" style="font-weight:600;">${esc(r.name || "")}</td>
                <td><span class="tag ${r.verified ? "tag-ok" : "tag-warn"}">${r.verified ? "Zweryfikowana" : "Hipoteza RE"}</span></td>
                <td>${esc(r.comment || "")}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      `;
    }
  }

  function renderFilesList(backups, exportsList) {
    const el = $("#esys-files-list");
    const items = [];
    backups.forEach((b) => {
      const badgeCls = b.manifest_corrupt ? "tag-danger" : (b.ok === false ? "tag-warn" : "tag-ok");
      const badgeTxt = b.manifest_corrupt
        ? L("Uszkodzony manifest", "Corrupt manifest", "Skadat manifest")
        : (b.ok === false ? L("Niepełny backup", "Incomplete backup", "Ofullständig backup") : "Backup");
      items.push(`
        <button class="list-row" type="button" data-fscope="backups" data-frel="${esc(b.svt_rel || b.manifest_rel || `${b.name}/golden_manifest.json`)}">
          <span class="list-row-title"><span class="tag ${badgeCls}">${badgeTxt}</span> ${esc(b.name)}</span>
          <span class="list-row-sub mono">VIN ${esc(b.vin || L("brak", "none", "ingen"))} (${esc(L(`${b.file_count} plików`, `${b.file_count} files`, `${b.file_count} filer`))})</span>
        </button>
      `);
    });
    exportsList.forEach((ex) => {
      items.push(`
        <button class="list-row" type="button" data-fscope="exports" data-frel="${esc(ex.rel)}">
          <span class="list-row-title"><span class="tag tag-accent">${esc(ex.kind)}</span> ${esc(ex.name)}</span>
          <span class="list-row-sub mono">${fmtBytes(ex.size_bytes)} (${fmtTime(ex.mtime)})</span>
        </button>
      `);
    });
    $("#esys-files-count").textContent = String(items.length);
    el.innerHTML = items.length ? items.join("") : `<div class="empty-box"><p>${esc(L("Brak kopii zapasowych i eksportów w katalogu data/.", "No backups or exports in the data/ directory.", "Inga säkerhetskopior eller exporter i mappen data/."))}</p></div>`;
    el.querySelectorAll("[data-frel]").forEach((row) => {
      row.addEventListener("click", () => openEsysFile(row.dataset.fscope, row.dataset.frel));
    });
  }

  async function openEsysFile(scope, rel) {
    const myGen = (state.esysFileGen = (state.esysFileGen || 0) + 1);
    // #6: remember the open file so applyUiLang() can repaint its chrome (truncation banner, headers)
    state.esysFileLast = { scope, rel };
    $("#esys-file-title").textContent = `${scope}/${rel}`;
    if (scope === "exports" && String(rel || "").toLowerCase().endsWith(".svg")) {
      const mediaUrl = "/api/media/" + String(rel).split("/").map(encodeURIComponent).join("/");
      $("#esys-file-viewer").innerHTML = `
        <div class="media-item" data-media-url="${esc(mediaUrl)}" data-media-cap="${esc(rel)}">
          <img src="${esc(mediaUrl)}" alt="${esc(rel)}" style="max-height:420px;" />
          <span class="media-label">${esc(L("Kliknij, aby powiększyć grafikę SVG", "Click to enlarge the SVG graphic", "Klicka för att förstora SVG-grafiken"))}</span>
        </div>
      `;
      wireMediaClicks($("#esys-file-viewer"));
      return;
    }
    $("#esys-file-viewer").innerHTML = `<div class="empty-box"><p>${esc(L("Wczytywanie zawartości pliku...", "Loading file contents...", "Läser in filens innehåll..."))}</p></div>`;
    const data = await fetchJson(`/api/esys/file?scope=${encodeURIComponent(scope)}&rel=${encodeURIComponent(rel)}`);
    if (myGen !== state.esysFileGen) return;
    if (!data.ok) {
      $("#esys-file-viewer").innerHTML = `<div class="empty-box"><p>${esc(data.error || L("Błąd odczytu pliku.", "File read error.", "Fel vid läsning av filen."))}</p></div>`;
      return;
    }
    const truncBanner = data.truncated
      ? `<div class="empty-box" style="margin-bottom:8px;padding:8px 12px;color:var(--warn);">${esc(L(`Podgląd został skrócony do 512 KB (pełny rozmiar: ${fmtBytes(data.size_bytes)}).`, `Preview truncated to 512 KB (full size: ${fmtBytes(data.size_bytes)}).`, `Förhandsvisningen är förkortad till 512 KB (full storlek: ${fmtBytes(data.size_bytes)}).`))}</div>`
      : "";
    if (data.svt && data.svt.ecus) {
      $("#esys-file-viewer").innerHTML = truncBanner + `
        <table class="grid-table">
          <thead><tr><th>${esc(L("Adres", "Address", "Adress"))}</th><th>${esc(L("Sterownik", "Control unit", "Styrdon"))}</th><th>${esc(L("Opis", "Description", "Beskrivning"))}</th></tr></thead>
          <tbody>${data.svt.ecus.map((e) => `<tr><td class="mono">${esc(e.diag_hex || e.diag_addr_hex || "")}</td><td>${esc(e.base_variant || "")}</td><td>${esc(e.description || "")}</td></tr>`).join("")}</tbody>
        </table>
      `;
    } else if (data.json !== null && data.json !== undefined) {
      $("#esys-file-viewer").innerHTML = truncBanner + `<pre class="code-doc mono">${esc(JSON.stringify(data.json, null, 2))}</pre>`;
    } else {
      $("#esys-file-viewer").innerHTML = truncBanner + `<pre class="code-doc mono">${esc(data.text || "")}</pre>`;
    }
  }

  $("#btn-esys-refresh").addEventListener("click", loadEsysOverview);

  function renderDictionaries(dicts, filter) {
    const f = (filter || "").trim().toLowerCase();
    const fHex = f.startsWith("0x") ? f.slice(2) : f;
    const buildTable = (obj) => {
      const rows = Object.entries(obj || {}).filter(([k, v]) => !f || k.toLowerCase().includes(f) || (fHex && k.toLowerCase().includes(fHex)) || JSON.stringify(v).toLowerCase().includes(f));
      return `
        <table class="grid-table">
          <thead><tr><th>${esc(L("Kod", "Code", "Hexkod"))}</th><th>${esc(L("Nazwa", "Name", "Namn"))}</th><th>${esc(L("ECU / Kategoria", "ECU / Category", "Styrdon / Kategori"))}</th></tr></thead>
          <tbody>
            ${rows.slice(0, 120).map(([k, v]) => `
              <tr>
                <td class="mono" style="color:var(--accent-hi);font-weight:600;">0x${esc(k)}</td>
                <td>${esc(v.name || v)}</td>
                <td style="font-size:12px;color:var(--fg-secondary);">${esc([v.ecu, v.category].filter(Boolean).join(" / "))}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      `;
    };
    $("#dict-fsc-table").innerHTML = buildTable(dicts.fsc);
    $("#dict-sfa-table").innerHTML = buildTable(dicts.sfa);
  }

  $("#dict-filter").addEventListener("input", (e) => {
    state.dictFilter = e.target.value || "";
    if (state.esysData?.dictionaries) renderDictionaries(state.esysData.dictionaries, state.dictFilter);
  });

  // ------------------------------------------------------------------------
  // SSE Stream & Boot
  // ------------------------------------------------------------------------
  function connectSse() {
    const el = $("#sse-status");
    const es = new EventSource("/api/events/stream");
    es.addEventListener("state", (ev) => {
      try {
        const parsed = JSON.parse(ev.data);
        el.classList.add("connected");
        el.innerHTML = `<span class="status-dot" aria-hidden="true"></span><span>${esc(L("Strumień SSE aktywny", "SSE stream active", "SSE-ström aktiv"))}</span>`;
        state.linkLost = "";
        applyStateSnapshot(parsed);
      } catch (_) {}
    });
    es.onerror = () => {
      el.classList.remove("connected");
      el.innerHTML = `<span class="status-dot" aria-hidden="true"></span><span>${esc(L("Ponawianie strumienia", "Reconnecting stream", "Återansluter dataström"))}</span>`;
      state.linkLost = "sse";
      renderShieldPill(null);
      if (state.latest) renderSafetyView(state.latest.arbiter || {}, state.latest.safety_config || {}, {}, state.latest.audit_tail || []);
    };
  }

  // ------------------------------------------------------------------------
  // Localized UI (PL / EN / SV)
  // ------------------------------------------------------------------------
  const UI_LANGS = ["pl", "en", "sv"];
  const UI_I18N = {
    pl: {
      readonly_tag: "Tylko odczyt",
      appearance_btn: "Wygląd",
      appearance_preset: "Motyw",
      appearance_default: "Workbench (domyślny)",
      appearance_note: "Ustawienie zapisuje się tylko w tej przeglądarce i nie trafia do serwera ani do pojazdu. Motyw zmienia tła i kolor akcentu. Kolory stanu (OK, ostrzeżenie, zagrożenie) są stałe dla trybu jasnego i ciemnego.",
      no_session: "Brak sesji",
      lbl_connection: "Połączenie",
      lbl_rpm: "Obroty",
      lbl_speed: "Prędkość",
      bus_unknown: "Status magistrali nieznany",
      mode_observer: "Obserwator",
      mode_live: "Odczyt live",
      nav_overview: "Przegląd",
      nav_ista: "ISTA+ Baza",
      nav_telemetry: "Telemetria",
      nav_esys: "E-Sys Offline",
      nav_safety: "Bezpieczeństwo",
      sse_connecting: "Łączenie strumienia",
      rail_caption: "Lokalny interfejs 127.0.0.1 bez możliwości zapisu do ECU. Wszystkie zmiany wykonuje MCP z weryfikacją SafetyGate.",
      h1_overview: "Stanowisko diagnostyczne AI",
      lead_overview: "Nasłuch strumienia MCP w trybie pasywnym. Wywołania narzędzi pojawiają się na żywo.",
      dme_protected: "DME 0x12 / 0x13 chronione",
      follow_ai: "Śledź kontekst AI",
      h2_ecu_topology: "Topologia sterowników ECU",
      key_ok: "Odpowiada",
      key_dtc: "Błąd DTC",
      key_dme: "Chroniony DME",
      key_idle: "Brak odczytu",
      h2_spotlight: "Podgląd kontekstu AI",
      waiting: "Oczekiwanie",
      empty_spotlight: "Gdy AI sprawdzi błąd DTC, dokument naprawczy ISTA+, schemat elektryczny SVG, raport zdrowia lub różnice NCD, podgląd pojawi się tutaj automatycznie.",
      h2_mcp_stream: "Strumień MCP",
      h1_ista: "Baza serwisowa ISTA+ 4.62",
      lead_ista: "Przeszukiwanie lokalnej bazy SQLite offline: kody błędów, instrukcje krok po kroku ze zdjęciami, schematy SVG i momenty dokręcania.",
      ista_opt_fault: "Kod błędu DTC",
      ista_opt_docs: "Instrukcje i procedury",
      ista_opt_wiring: "Schematy elektryczne SVG",
      ista_opt_torques: "Momenty dokręcania i płyny",
      ista_opt_vin: "Dekoder VIN",
      ista_query_ph: "Wpisz kod hex (np. 8041B6), hasło (np. spark plug, BDC) lub 17-znakowy VIN...",
      ista_model_ph: "Model (np. F48)",
      btn_search: "Szukaj",
      h1_telemetry: "Telemetria i wykresy parametrów",
      lead_telemetry: "Odczyt wyłącznie bez zapisu (EDIABAS Read-Only). Gdy AI przejmie magistralę, próbkowanie zatrzymuje się automatycznie.",
      btn_reset_peaks: "Zeruj maksima",
      btn_export_csv: "Eksportuj CSV",
      btn_start_live: "Rozpocznij odczyt",
      btn_stop_live: "Zatrzymaj odczyt",
      btn_demo: "Symulacja biurkowa",
      h1_esys: "E-Sys Offline i baza kodowania",
      lead_esys: "Podgląd drzewa sterowników SVT, 23 plików Cheat Sheets XML, definicji OpenCAFDMap, kopii zapasowych oraz słowników FSC i SFA.",
      btn_refresh: "Odśwież dane",
      sub_svt: "Drzewo SVT",
      sub_ocm: "OpenCAFDMap i RE",
      sub_files: "Kopie i pliki Diff",
      sub_dicts: "Słownik FSC i SFA",
      h1_safety: "Bezpieczeństwo magistrali i dziennik audytu",
      lead_safety: "Stan blokady VehicleBusArbiter, aktywne progi ochronne SafetyGate oraz historia zapisów bezpieczeństwa.",
      state_unknown: "Status nieznany",
      h2_safety_limits: "Limity SafetyGate",
      state_active: "Aktywne",
      h2_audit_log: "Dziennik audytu bezpieczeństwa",
      pk_rpm: "Maks. obroty",
      pk_speed: "Maks. prędkość",
      pk_boost: "Maks. doładowanie",
      pk_oil: "Maks. olej",
      pk_volt: "Min. KL30",
      pk_0100: "Czas 0–100 km/h",
      ch_speed_rpm: "Prędkość i obroty silnika",
      leg_rpm: "Obroty (rpm)",
      leg_speed: "Prędkość (km/h)",
      ch_boost_temp: "Doładowanie i temperatury",
      leg_boost: "Doładowanie (bar)",
      leg_oil: "Olej (°C)",
      leg_coolant: "Ciecz (°C)",
      h2_last_sample: "Ostatnia próbka EDIABAS",
      h2_cs_catalog: "Katalog kodowań FDL (XML)",
      cs_query_ph: "Szukaj (np. start stop, carplay, mirror)...",
      cs_caf_ph: "CAFD (opcjonalnie)",
      btn_filter: "Filtruj",
      // --- #4: keys added for previously-untranslatable static DOM ---
      readonly_tag_title: "Serwer UI nie zawiera żadnych endpointów zapisu do pojazdu",
      yield_default: "Odczyt live wstrzymany. AI przejęło magistralę pojazdu.",
      ai_idle_narration: "Gotowy. Oczekiwanie na polecenie MCP.",
      no_tool: "brak narzędzia",
      standby: "Czuwanie",
      plan_none: "Plan: brak",
      empty_stream: "Brak zarejestrowanych wywołań w tej sesji. Uruchom narzędzie MCP w czacie, aby zobaczyć jego przebieg i czas wykonania.",
      examples_label: "Przykłady:",
      chip_spark_plugs: "Świece zapłonowe",
      chip_brake_torques: "Momenty hamulców",
      chip_bdc_diagram: "Schemat BDC",
      chip_vin_f48: "Dekoder VIN F48",
      h2_results: "Wyniki",
      empty_ista_results: "Wpisz zapytanie powyżej lub wybierz przykład. Kliknięcie wyniku otworzy pełną instrukcję ze zdjęciami lub interaktywny schemat SVG.",
      doc_preview: "Podgląd dokumentu",
      empty_ista_viewer: "Wybierz dokument z listy po lewej. Ilustracje naprawcze otwierają się w powiększeniu, a schematy SSP obsługują zoom rolką i przeciąganie.",
      empty_raw_readings: "Uruchom odczyt z podłączonego samochodu albo włącz Symulację biurkową, aby przetestować wskaźniki i wykresy bez pojazdu.",
      h2_svt_modules: "Moduły w pliku SVT",
      no_svt_file: "Brak pliku SVT",
      loading_svt: "Ładowanie drzewa SVT...",
      h2_re_defs: "Własne definicje reverse-engineering (my_names.tsv)",
      checking: "Sprawdzanie",
      h2_backups_exports: "Kopie zapasowe i eksporty",
      file_preview: "Podgląd pliku",
      empty_file_viewer: "Wybierz kopię zapasową lub eksport z listy, aby wyświetlić zawartość w trybie tylko do odczytu.",
      dict_filter_ph: "Filtruj kod hex lub opis (np. 0143, CarPlay, 011F, KAFAS)...",
      h2_fsc_codes: "Kody FSC / SWT (AppID)",
      h2_sfa_tokens: "Tokeny SFA (Secure Feature Activation)",
      ista_media_preview: "Podgląd grafiki ISTA+",
      btn_close: "Zamknij",
      lbl_ista_mode: "Typ zapytania ISTA+",
      lbl_ista_query: "Szukana fraza",
      lbl_ista_model: "Filtr modelu",
      lbl_gauge_preset: "Zestaw parametrów EDIABAS",
      lbl_gauge_interval: "Interwał próbkowania",
      lbl_dict_filter: "Filtruj kody FSC i SFA",
      aria_vehicle_strip: "Bieżący stan pojazdu",
      aria_ui_mode: "Tryb komunikacji UI",
      aria_rail: "Sekcje stanowiska",
      aria_mcp_stream: "Strumień zdarzeń MCP",
      aria_examples: "Przykładowe wyszukiwania",
      aria_zoom_in: "Powiększ schemat",
      aria_zoom_out: "Pomniejsz schemat",
      aria_instruments: "Wskaźniki bieżące",
      aria_peaks: "Wartości szczytowe sesji",
      aria_chart_speed_rpm: "Wykres prędkości i obrotów w czasie",
      aria_chart_boost_temp: "Wykres doładowania i temperatur w czasie",
      aria_esys_subnav: "Moduły E-Sys Offline",
    },
    en: {
      readonly_tag: "Read-Only",
      appearance_btn: "Appearance",
      appearance_preset: "Theme",
      appearance_default: "Workbench (default)",
      appearance_note: "Stored in this browser only; nothing is sent to the server or the vehicle. A theme changes surfaces and the accent colour. The OK, warning and danger colours are fixed for light and dark mode.",
      no_session: "No session",
      lbl_connection: "Connection",
      lbl_rpm: "RPM",
      lbl_speed: "Speed",
      bus_unknown: "Bus status unknown",
      mode_observer: "Observer",
      mode_live: "Live Read",
      nav_overview: "Overview",
      nav_ista: "ISTA+ KB",
      nav_telemetry: "Telemetry",
      nav_esys: "E-Sys Offline",
      nav_safety: "Safety",
      sse_connecting: "Connecting stream",
      rail_caption: "Local 127.0.0.1 read-only cockpit with zero ECU write endpoints. All writes go through MCP with SafetyGate.",
      h1_overview: "AI Diagnostic Workbench",
      lead_overview: "Passive MCP event stream monitor. Tool calls appear live as the assistant works.",
      dme_protected: "DME 0x12 / 0x13 protected",
      follow_ai: "Auto-follow AI context",
      h2_ecu_topology: "ECU Topology Matrix",
      key_ok: "Responding",
      key_dtc: "DTC Fault",
      key_dme: "Protected DME",
      key_idle: "Not read",
      h2_spotlight: "AI Context Spotlight",
      waiting: "Waiting",
      empty_spotlight: "When AI inspects a DTC fault, ISTA+ repair manual, SVG wiring diagram, health report, or NCD diff, the preview appears here automatically.",
      h2_mcp_stream: "MCP Stream",
      h1_ista: "ISTA+ 4.62 Service Knowledge Base",
      lead_ista: "Offline local SQLite search: DTC fault codes, step-by-step repair manuals with images, SVG wiring diagrams, and tightening torques.",
      ista_opt_fault: "DTC Fault Code",
      ista_opt_docs: "Manuals & Procedures",
      ista_opt_wiring: "SVG Wiring Diagrams",
      ista_opt_torques: "Torques & Fluids",
      ista_opt_vin: "VIN Decoder",
      ista_query_ph: "Enter hex code (e.g. 8041B6), keyword (e.g. spark plug, BDC), or 17-char VIN...",
      ista_model_ph: "Model (e.g. F48)",
      btn_search: "Search",
      h1_telemetry: "Live Telemetry & Parameter Charts",
      lead_telemetry: "Strictly read-only (EDIABAS Read-Only). Sampling pauses automatically whenever AI acquires the vehicle bus.",
      btn_reset_peaks: "Reset Peaks",
      btn_export_csv: "Export CSV",
      btn_start_live: "Start Polling",
      btn_stop_live: "Stop Polling",
      btn_demo: "Desk Simulation",
      h1_esys: "E-Sys Offline & Coding Database",
      lead_esys: "Browse SVT ECU tree, 23 XML Cheat Sheets, OpenCAFDMap definitions, Golden Backups, and FSC / SFA dictionaries.",
      btn_refresh: "Refresh",
      sub_svt: "SVT Tree",
      sub_ocm: "OpenCAFDMap & RE",
      sub_files: "Backups & Diffs",
      sub_dicts: "FSC & SFA Dictionary",
      h1_safety: "Bus Safety & Security Audit Log",
      lead_safety: "VehicleBusArbiter lock state, active SafetyGate thresholds, and security audit history.",
      state_unknown: "Status unknown",
      h2_safety_limits: "SafetyGate Limits",
      state_active: "Active",
      h2_audit_log: "Security Audit Log",
      pk_rpm: "Peak RPM",
      pk_speed: "Peak Speed",
      pk_boost: "Peak Boost",
      pk_oil: "Peak Oil",
      pk_volt: "Min KL30",
      pk_0100: "0–100 km/h",
      ch_speed_rpm: "Vehicle Speed & Engine RPM",
      leg_rpm: "RPM",
      leg_speed: "Speed (km/h)",
      ch_boost_temp: "Boost Pressure & Temperatures",
      leg_boost: "Boost (bar)",
      leg_oil: "Oil (°C)",
      leg_coolant: "Coolant (°C)",
      h2_last_sample: "Latest EDIABAS Sample",
      h2_cs_catalog: "FDL Coding Catalog (XML)",
      cs_query_ph: "Search (e.g. start stop, carplay, mirror)...",
      cs_caf_ph: "CAFD (optional)",
      btn_filter: "Filter",
      // --- #4: keys added for previously-untranslatable static DOM ---
      readonly_tag_title: "The UI server exposes no vehicle write endpoints whatsoever",
      yield_default: "Live read paused. AI acquired the vehicle bus.",
      ai_idle_narration: "Ready. Waiting for MCP command.",
      no_tool: "no tool",
      standby: "Standby",
      plan_none: "Plan: none",
      empty_stream: "No tool calls recorded in this session. Run an MCP tool in chat to see its progress and execution time here.",
      examples_label: "Examples:",
      chip_spark_plugs: "Spark plugs",
      chip_brake_torques: "Brake torques",
      chip_bdc_diagram: "BDC diagram",
      chip_vin_f48: "VIN decoder F48",
      h2_results: "Results",
      empty_ista_results: "Enter a query above or pick an example. Clicking a result opens the full manual with images, or an interactive SVG diagram.",
      doc_preview: "Document preview",
      empty_ista_viewer: "Pick a document from the list on the left. Repair illustrations open zoomed, and SSP diagrams support scroll-wheel zoom and drag.",
      empty_raw_readings: "Start polling a connected vehicle, or enable Desk Simulation to exercise the instruments and charts without a car.",
      h2_svt_modules: "Modules in the SVT file",
      no_svt_file: "No SVT file",
      loading_svt: "Loading SVT tree...",
      h2_re_defs: "Custom reverse-engineering definitions (my_names.tsv)",
      checking: "Checking",
      h2_backups_exports: "Backups & exports",
      file_preview: "File preview",
      empty_file_viewer: "Pick a backup or export from the list to display its contents read-only.",
      dict_filter_ph: "Filter by hex code or description (e.g. 0143, CarPlay, 011F, KAFAS)...",
      h2_fsc_codes: "FSC / SWT codes (AppID)",
      h2_sfa_tokens: "SFA tokens (Secure Feature Activation)",
      ista_media_preview: "ISTA+ image preview",
      btn_close: "Close",
      lbl_ista_mode: "ISTA+ query type",
      lbl_ista_query: "Search phrase",
      lbl_ista_model: "Model filter",
      lbl_gauge_preset: "EDIABAS parameter set",
      lbl_gauge_interval: "Sampling interval",
      lbl_dict_filter: "Filter FSC and SFA codes",
      aria_vehicle_strip: "Current vehicle state",
      aria_ui_mode: "UI communication mode",
      aria_rail: "Workbench sections",
      aria_mcp_stream: "MCP event stream",
      aria_examples: "Example searches",
      aria_zoom_in: "Zoom in on diagram",
      aria_zoom_out: "Zoom out of diagram",
      aria_instruments: "Current instrument readings",
      aria_peaks: "Session peak values",
      aria_chart_speed_rpm: "Chart of vehicle speed and engine RPM over time",
      aria_chart_boost_temp: "Chart of boost pressure and temperatures over time",
      aria_esys_subnav: "E-Sys Offline modules",
    },
    sv: {
      readonly_tag: "Endast läsning",
      appearance_btn: "Utseende",
      appearance_preset: "Tema",
      appearance_default: "Workbench (standard)",
      appearance_note: "Sparas bara i den här webbläsaren. Inget skickas till servern eller bilen. Ett tema ändrar bakgrunder och accentfärg. Statusfärgerna (OK, varning, fara) är fasta för ljust och mörkt läge.",
      no_session: "Ingen session",
      lbl_connection: "Anslutning",
      lbl_rpm: "Varvtal",
      lbl_speed: "Hastighet",
      bus_unknown: "Bussens status okänd",
      mode_observer: "Observatör",
      mode_live: "Live-avläsning",
      nav_overview: "Översikt",
      nav_ista: "ISTA+ databas",
      nav_telemetry: "Telemetri",
      nav_esys: "E-Sys offline",
      nav_safety: "Säkerhet",
      sse_connecting: "Ansluter dataström",
      rail_caption: "Lokalt gränssnitt på 127.0.0.1 utan skrivning till styrdon. Alla skrivningar går via MCP med kontroll i SafetyGate.",
      h1_overview: "AI-diagnosstation",
      lead_overview: "Passiv avlyssning av MCP-händelseströmmen. Verktygsanrop visas live medan assistenten arbetar.",
      dme_protected: "DME 0x12 / 0x13 skyddade",
      follow_ai: "Följ AI-kontext",
      h2_ecu_topology: "Styrdonstopologi (ECU)",
      key_ok: "Svarar",
      key_dtc: "Felkod (DTC)",
      key_dme: "Skyddad DME",
      key_idle: "Ej avläst",
      h2_spotlight: "AI-kontext i fokus",
      waiting: "Väntar",
      empty_spotlight: "När AI:n granskar en felkod (DTC), en reparationsanvisning i ISTA+, ett SVG-kopplingsschema, en hälsorapport eller NCD-skillnader visas förhandsvisningen här automatiskt.",
      h2_mcp_stream: "MCP-ström",
      h1_ista: "ISTA+ 4.62 servicedatabas",
      lead_ista: "Offlinesökning i lokal SQLite-databas: felkoder (DTC), reparationsanvisningar steg för steg med bilder, SVG-kopplingsscheman och åtdragningsmoment.",
      ista_opt_fault: "Felkod (DTC)",
      ista_opt_docs: "Anvisningar och procedurer",
      ista_opt_wiring: "SVG-kopplingsscheman",
      ista_opt_torques: "Åtdragningsmoment och vätskor",
      ista_opt_vin: "VIN-avkodare",
      ista_query_ph: "Ange hexkod (t.ex. 8041B6), sökord (t.ex. spark plug, BDC) eller VIN med 17 tecken...",
      ista_model_ph: "Modell (t.ex. F48)",
      btn_search: "Sök",
      h1_telemetry: "Telemetri och parameterdiagram",
      lead_telemetry: "Endast läsning (EDIABAS Read-Only). Avläsningen pausas automatiskt när AI:n tar över fordonsbussen.",
      btn_reset_peaks: "Nollställ statistik",
      btn_export_csv: "Exportera CSV",
      btn_start_live: "Starta avläsning",
      btn_stop_live: "Stoppa avläsning",
      btn_demo: "Skrivbordssimulering",
      h1_esys: "E-Sys offline och kodningsdatabas",
      lead_esys: "Bläddra i SVT-trädet med styrdon, 23 Cheat Sheets i XML, OpenCAFDMap-definitioner, Golden Backups och FSC-/SFA-ordlistor.",
      btn_refresh: "Uppdatera",
      sub_svt: "SVT-träd",
      sub_ocm: "OpenCAFDMap och RE",
      sub_files: "Säkerhetskopior och diffar",
      sub_dicts: "FSC- och SFA-ordlista",
      h1_safety: "Fordonsbussens säkerhet och granskningslogg",
      lead_safety: "Låsstatus för VehicleBusArbiter, aktiva gränsvärden i SafetyGate och historik över säkerhetshändelser.",
      state_unknown: "Läge okänt",
      h2_safety_limits: "Gränsvärden i SafetyGate",
      state_active: "Aktiva",
      h2_audit_log: "Granskningslogg",
      pk_rpm: "Max varvtal",
      pk_speed: "Max hastighet",
      pk_boost: "Max laddtryck",
      pk_oil: "Max oljetemp.",
      pk_volt: "Min KL30",
      pk_0100: "0–100 km/h",
      ch_speed_rpm: "Hastighet och motorvarvtal",
      leg_rpm: "Varvtal (rpm)",
      leg_speed: "Hastighet (km/h)",
      ch_boost_temp: "Laddtryck och temperaturer",
      leg_boost: "Laddtryck (bar)",
      leg_oil: "Olja (°C)",
      leg_coolant: "Kylvätska (°C)",
      h2_last_sample: "Senaste EDIABAS-avläsning",
      h2_cs_catalog: "FDL-kodningskatalog (XML)",
      cs_query_ph: "Sök (t.ex. start stop, carplay, mirror)...",
      cs_caf_ph: "CAFD (valfritt)",
      btn_filter: "Filtrera",
      readonly_tag_title: "UI-servern har inga endpoints som skriver till bilen",
      yield_default: "Live-avläsningen är pausad. AI har tagit över bussen.",
      ai_idle_narration: "Redo. Väntar på ett MCP-kommando.",
      no_tool: "inget verktyg",
      standby: "Viloläge",
      plan_none: "Plan: ingen",
      empty_stream: "Inga registrerade verktygsanrop i den här sessionen ännu. Anropa ett MCP-verktyg i chatten för att följa förlopp och svarstid.",
      examples_label: "Exempel:",
      chip_spark_plugs: "Tändstift",
      chip_brake_torques: "Bromsmoment",
      chip_bdc_diagram: "BDC-schema",
      chip_vin_f48: "VIN-avkodare F48",
      h2_results: "Resultat",
      empty_ista_results: "Skriv en sökning ovan eller välj ett exempel. Ett klick på en träff öppnar hela anvisningen med bilder eller ett interaktivt SVG-schema.",
      doc_preview: "Förhandsvisning av dokument",
      empty_ista_viewer: "Välj ett dokument i listan till vänster. Reparationsbilder öppnas förstorade, och SSP-scheman kan zoomas med hjulet och dras.",
      empty_raw_readings: "Starta en avläsning från den anslutna bilen, eller slå på skrivbordssimuleringen för att testa mätare och diagram utan bil.",
      h2_svt_modules: "Styrdon i SVT-filen",
      no_svt_file: "Ingen SVT-fil",
      loading_svt: "Läser in SVT-trädet...",
      h2_re_defs: "Egna reverse engineering-definitioner (my_names.tsv)",
      checking: "Kontrollerar",
      h2_backups_exports: "Säkerhetskopior och exporter",
      file_preview: "Förhandsvisning av fil",
      empty_file_viewer: "Välj en säkerhetskopia eller export i listan för att visa innehållet skrivskyddat.",
      dict_filter_ph: "Filtrera på hexkod eller beskrivning (t.ex. 0143, CarPlay, 011F, KAFAS)...",
      h2_fsc_codes: "FSC-/SWT-koder (AppID)",
      h2_sfa_tokens: "SFA-token (Secure Feature Activation)",
      ista_media_preview: "Förhandsvisning av ISTA+-bild",
      btn_close: "Stäng",
      lbl_ista_mode: "Typ av ISTA+-sökning",
      lbl_ista_query: "Sökfras",
      lbl_ista_model: "Modellfilter",
      lbl_gauge_preset: "EDIABAS-parameteruppsättning",
      lbl_gauge_interval: "Avläsningsintervall",
      lbl_dict_filter: "Filtrera FSC- och SFA-koder",
      aria_vehicle_strip: "Bilens aktuella läge",
      aria_ui_mode: "UI-kommunikationsläge",
      aria_rail: "Arbetsstationens delar",
      aria_mcp_stream: "MCP-händelseström",
      aria_examples: "Exempelsökningar",
      aria_zoom_in: "Zooma in schemat",
      aria_zoom_out: "Zooma ut schemat",
      aria_instruments: "Aktuella mätare",
      aria_peaks: "Sessionens toppvärden",
      aria_chart_speed_rpm: "Hastighet och varvtal över tid",
      aria_chart_boost_temp: "Laddtryck och temperaturer över tid",
      aria_esys_subnav: "E-Sys Offline-moduler",
    },
  };

  /* #6: repaint every panel that was already rendered. applyUiLang() previously refreshed only the
     instruments, peaks, state snapshot and cheat sheets, leaving 10 panels — including the whole ISTA+
     view, both chart placeholders and the preset dropdown — in the previous language until the operator
     re-triggered the fetch that produced them. Each branch is guarded on its own cache, so this is a
     no-op for panels the operator has not opened yet. */
  function rerenderLocalizedPanels() {
    initInstruments();
    renderPeaks();
    renderTelemetryPresets();
    renderSampleMeta();
    drawAllCharts();
    if (state.latest) applyStateSnapshot(state.latest);
    // applyStateSnapshot() short-circuits the spotlight when the auto_follow identity is unchanged,
    // which is always the case on a language switch, so repaint it explicitly.
    if (state.lastAutoFollowPayload) renderAutoFollow(state.lastAutoFollowPayload);
    if (state.istaLast) renderIstaSearch();
    if (state.esysLoaded && state.esysData) {
      // Mirrors loadEsysOverview() exactly, including the absent-data cases: guarding each call on
      // its payload being present would skip the empty states, and the empty states are where the
      // stale copy is most visible (an operator with no SVT backup yet sees nothing else).
      const esys = state.esysData;
      renderSvtTree(esys.latest_svt);
      renderCheatSheets(esys.cheatsheets);
      renderOcm(esys.opencafdmap);
      renderFilesList(esys.backups || [], esys.exports || []);
      renderDictionaries(esys.dictionaries || {}, state.dictFilter);
    }
    if (state.esysFileLast) {
      openEsysFile(state.esysFileLast.scope, state.esysFileLast.rel).catch(() => {});
    }
    if (state.lastEdiabasScalars) {
      renderEdiabasSampleTable();
    } else if (state.lastRawReadingRows) {
      $("#raw-readings-grid").innerHTML = renderKvTable(state.lastRawReadingRows());
    }
  }

  function applyUiLang(lang) {
    const eff = UI_LANGS.includes(lang) ? lang : "pl";
    state.lang = eff;
    try { localStorage.setItem("bmw_bridge_lang", eff); } catch (_) {}
    document.documentElement.lang = eff;
    const dict = UI_I18N[eff];
    $$("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key && dict[key] !== undefined) el.textContent = dict[key];
    });
    $$("[data-i18n-placeholder]").forEach((el) => {
      const key = el.getAttribute("data-i18n-placeholder");
      if (key && dict[key] !== undefined) el.setAttribute("placeholder", dict[key]);
    });
    // #4: title and aria-label had no translation path at all, so screen-reader users on EN got a
    // fully Polish document (WCAG 3.1.2 failure in addition to the localization bug).
    $$("[data-i18n-title]").forEach((el) => {
      const key = el.getAttribute("data-i18n-title");
      if (key && dict[key] !== undefined) el.setAttribute("title", dict[key]);
    });
    $$("[data-i18n-aria]").forEach((el) => {
      const key = el.getAttribute("data-i18n-aria");
      if (key && dict[key] !== undefined) el.setAttribute("aria-label", dict[key]);
    });
    UI_LANGS.forEach((code) => {
      const btn = $(`#btn-lang-${code}`);
      if (!btn) return;
      btn.classList.toggle("active", eff === code);
      btn.setAttribute("aria-pressed", String(eff === code));
    });
    const sseEl = $("#sse-status");
    if (sseEl && sseEl.classList.contains("connected")) {
      sseEl.innerHTML = `<span class="status-dot" aria-hidden="true"></span><span>${esc(L("Strumień SSE aktywny", "SSE stream active", "SSE-ström aktiv"))}</span>`;
    }
    rerenderLocalizedPanels();
  }

  UI_LANGS.forEach((code) => $(`#btn-lang-${code}`)?.addEventListener("click", () => applyUiLang(code)));

  /* Appearance panel: a visual preference only. Stored in localStorage, never sent to the server
     or the vehicle. boot-lang.js applies the saved theme before first paint and owns the list of
     presets (window.__BMW_UI_THEMES__: name -> "dark" | "light"). */
  const UI_THEMES = window.__BMW_UI_THEMES__ || {};
  function applyUiTheme(theme) {
    const eff = Object.prototype.hasOwnProperty.call(UI_THEMES, theme) ? theme : "default";
    const root = document.documentElement;
    if (eff === "default") {
      root.removeAttribute("data-theme");
      root.removeAttribute("data-mode");
    } else {
      root.setAttribute("data-theme", eff);
      root.setAttribute("data-mode", UI_THEMES[eff]);
    }
    try { localStorage.setItem("bmw_bridge_theme", eff); } catch (_) {}
    themeRadios().forEach((r) => { r.checked = r.value === eff; });
    drawAllCharts();
  }
  function themeRadios() {
    return Array.from(document.querySelectorAll('input[name="ui-theme"]'));
  }
  const appearanceDialog = $("#appearance-dialog");
  $("#btn-appearance")?.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "default";
    themeRadios().forEach((r) => { r.checked = r.value === cur; });
    appearanceDialog?.showModal();
  });
  $("#appearance-close")?.addEventListener("click", () => appearanceDialog?.close());
  appearanceDialog?.addEventListener("click", (e) => { if (e.target === appearanceDialog) appearanceDialog.close(); });
  themeRadios().forEach((r) => r.addEventListener("change", () => applyUiTheme(r.value)));

  /* #7: resolve the startup language explicitly instead of defaulting everyone to Polish.
     Precedence: ?lang= URL param > operator's saved choice > install-wide [ui] language from
     bridge.toml > browser language > "pl". index.html resolves the first, second and fourth
     synchronously before first paint and leaves the result on window.__BMW_BOOT_LANG__; the
     config default can only arrive with /api/state, so it is applied here when nothing more
     specific was chosen. */
  function hasExplicitLangChoice() {
    try {
      const q = new URLSearchParams(window.location.search).get("lang");
      if (q && UI_LANGS.includes(String(q).trim().toLowerCase().split(/[-_]/)[0])) return true;
    } catch (_) {}
    try {
      return UI_LANGS.includes(String(localStorage.getItem("bmw_bridge_lang") || "").trim().toLowerCase());
    } catch (_) {
      return false;
    }
  }

  async function boot() {
    const explicit = hasExplicitLangChoice();
    applyUiLang(window.__BMW_BOOT_LANG__ || "pl");
    // Load presets asynchronously without blocking initial /api/state or SSE connection (#343)
    loadTelemetryPresets().catch(() => {});
    const initial = await fetchJson("/api/state");
    if (initial && initial.ok) {
      // Only the install-wide default may be overridden here; an explicit URL param or a saved
      // operator choice always wins, and a browser-language match is preferred over the config
      // default only when the operator has made no choice at all.
      if (!explicit && !window.__BMW_BOOT_LANG__ && UI_LANGS.includes(initial.ui_language)) {
        applyUiLang(initial.ui_language);
      }
      state.linkLost = "";
      applyStateSnapshot(initial);
    } else {
      state.linkLost = "state";
      renderShieldPill(null);
    }
    drawAllCharts();
    setTimeout(connectSse, 1200);
  }

  boot();
})();
