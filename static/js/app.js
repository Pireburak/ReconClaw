"use strict";

const $ = (id) => document.getElementById(id);
const SEVERITY = { critical: "Kritik", high: "Yüksek", medium: "Orta", low: "Düşük", info: "Bilgi" };
const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"];
const SEV_COLOR = { critical: "var(--red)", high: "var(--orange)", medium: "var(--yellow)", low: "var(--blue)" };
const VIEWS = {
    overview: ["OPERASYON MERKEZİ", "Hedef envanteri, tehdit durumu ve son istihbarat"],
    scan: ["YENİ TARAMA", "Hedefi belirle, kapsamı seç, keşfi başlat"],
    results: ["HEDEF DOSYASI", "Açık servisler, zafiyet eşleşmeleri, öneriler ve eklenti bulguları"],
    history: ["ARŞİV", "Kayıtlı operasyonlar: ara, aç, karşılaştır, sil"],
    compare: ["KARŞILAŞTIRMA", "İki tarama arasındaki değişim: açılan/kapanan portlar, yeni/çözülen bulgular"],
    map: ["AĞ KROKİSİ", "Hedefin açık servis topolojisi"],
    recon: ["PASİF KEŞİF", "Sertifika Şeffaflığı, DNS ve e-posta güvenliği ile saldırı yüzeyi"],
    monitors: ["SÜREKLİ İZLEME", "Zamanlanmış taramalar, değişim alarmları ve webhook bildirimleri"],
    settings: ["AYARLAR", "Görünüm, tarama varsayılanları, hesap güvenliği ve API erişimi"],
    plans: ["ABONELİK", "Erişim seviyeleri, kullanım kotası, doğrulanmış hedefler ve ödemeler"],
};
// Ek modüller sayfa açılınca çalışacak yükleyicilerini buraya kaydeder
const PAGE_HOOKS = {};
// Rapor ekrana basıldığında çalışacak ek işleyiciler (ör. intel.js derin analiz paneli)
const REPORT_HOOKS = [];

function currentView() {
    const view = (location.hash.slice(1) || "overview").split("?")[0];
    return VIEWS[view] ? view : "overview";
}

function onPage(view, loader) {
    PAGE_HOOKS[view] = loader;
    if (currentView() === view) loader();
}
const DEFAULTS_KEY = "rc-scan-defaults";

let currentReport = null;
let historyRows = [];
let uptimeBase = 0;
let uptimeAt = Date.now();
let me = null;
let sevFilter = "all";
let bellEvents = [];
let scanTimer = null;

// ------------------------------------------------------------------ yardımcılar
function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
}

function riskClass(score) {
    if (score > 75) return "risk-critical";
    if (score > 50) return "risk-high";
    if (score > 25) return "risk-medium";
    return "risk-low";
}

function riskColor(score) {
    return `var(--${{ "risk-low": "green", "risk-medium": "yellow", "risk-high": "orange", "risk-critical": "red" }[riskClass(score)]})`;
}

let lastUpgrade = { text: "", at: 0 };

function toast(message, type = "ok") {
    // Plan sınırı penceresi zaten açıldıysa aynı hatayı bir de bildirim olarak gösterme
    if (type === "err" && message === lastUpgrade.text && Date.now() - lastUpgrade.at < 2000) return;
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("toasts").appendChild(el);
    setTimeout(() => el.remove(), 4000);
}

async function api(url, options = {}) {
    const opts = { ...options, headers: { ...(options.headers || {}) } };
    if (opts.body && typeof opts.body !== "string") {
        opts.body = JSON.stringify(opts.body);
        opts.headers["Content-Type"] = "application/json";
    }
    const res = await fetch(url, opts);
    if (res.status === 401) {
        window.location.href = "/login";
        throw new Error("Oturum sona erdi.");
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 402) {
        showUpgrade(data.detail || "Bu özellik mevcut planınızda yok.");
        throw new Error(data.detail || "Plan sınırı");
    }
    if (!res.ok) {
        const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join(", ") : data.detail;
        throw new Error(detail || `HTTP ${res.status}`);
    }
    return data;
}

function hms(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const pad = (n) => String(n).padStart(2, "0");
    const d = Math.floor(s / 86400);
    return `${d ? d + "g " : ""}${pad(Math.floor(s / 3600) % 24)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

function download(name, content, type) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([content], { type }));
    link.download = name;
    link.click();
    URL.revokeObjectURL(link.href);
}

// ------------------------------------------------------------------ yönlendirme
function route() {
    const name = currentView();
    document.querySelectorAll("[data-page]").forEach((s) => { s.hidden = s.dataset.page !== name; });
    document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.view === name));
    $("viewTitle").textContent = VIEWS[name][0];
    $("viewSub").textContent = VIEWS[name][1];
    $("crumb").textContent = `RC-${String(Object.keys(VIEWS).indexOf(name)).padStart(2, "0")}`;
    closeModals();
    if (name === "overview") loadStats();
    if (name === "history" || name === "compare" || name === "map") loadHistory().then(() => {
        if (name === "compare") fillCompareSelects();
        if (name === "map") fillMapSelect();
    });
    if (name === "settings") loadSettings();
    if (name === "plans") loadPlans();
    PAGE_HOOKS[name]?.();
    if (name === "scan") setTimeout(() => $("target").focus(), 50);
    window.scrollTo({ top: 0 });
}

function go(view) {
    if (location.hash === `#${view}`) route();
    else location.hash = view;
}

// ------------------------------------------------------------------ özellik tanıtımı
const FEAT_KEY = "rc-hide-features";

function featuresVisible() {
    try { return localStorage.getItem(FEAT_KEY) !== "1"; } catch { return true; }
}

function setFeatures(show) {
    try { localStorage.setItem(FEAT_KEY, show ? "0" : "1"); } catch { /* yoksay */ }
    $("featuresBlock").hidden = !show;
    $("featToggle").checked = show;
}

function selectFeatureTab(name) {
    document.querySelectorAll("#featTabs [data-ftab]").forEach((b) => {
        const on = b.dataset.ftab === name;
        b.classList.toggle("on", on);
        b.setAttribute("aria-selected", on);
    });
    document.querySelectorAll("[data-fpanel]").forEach((p) => { p.hidden = p.dataset.fpanel !== name; });
}

// ------------------------------------------------------------------ saat & durum
function tick() {
    $("utcClock").textContent = new Date().toISOString().slice(11, 19);
    $("uptime").textContent = hms(uptimeBase + (Date.now() - uptimeAt) / 1000);
}

function setIndicators(stats) {
    uptimeBase = stats.uptime;
    uptimeAt = Date.now();
    $("indDb").classList.toggle("off", stats.db_status !== "ONLINE");
    $("indDb").textContent = `VERİTABANI: ${stats.db_status === "ONLINE" ? "ÇEVRİMİÇİ" : "ÇEVRİMDIŞI"}`;
    $("indEngine").textContent = stats.active_scans ? `MOTOR: MEŞGUL (${stats.active_scans})` : "MOTOR: HAZIR";
}

// ------------------------------------------------------------------ genel bakış
function donut(svg, segments, centerTop, centerBottom, centerColor) {
    const r = 48, c = 2 * Math.PI * r;
    const total = segments.reduce((s, x) => s + x.value, 0);
    let offset = 0;
    let arcs = `<circle cx="60" cy="60" r="${r}" fill="none" stroke="var(--panel-2)" stroke-width="12"/>`;
    if (total > 0) {
        segments.forEach((seg) => {
            if (!seg.value) return;
            const len = (seg.value / total) * c;
            arcs += `<circle cx="60" cy="60" r="${r}" fill="none" stroke="${seg.color}" stroke-width="12"
                stroke-dasharray="${len} ${c - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 60 60)"
/>`;
            offset += len;
        });
    }
    svg.innerHTML = `${arcs}
        <text x="60" y="60" text-anchor="middle" font-size="22" font-weight="800" style="fill:${centerColor}">${esc(centerTop)}</text>
        <text x="60" y="78" text-anchor="middle" font-size="8" style="fill:var(--muted)">${esc(centerBottom)}</text>`;
}

function renderTrend(trend) {
    const box = $("trendChart");
    if (!trend.length) {
        box.innerHTML = `<div class="empty">Trend için en az bir tarama gerekli.</div>`;
        return;
    }
    const W = 600, H = 230, L = 36, R = 16, T = 14, B = 34;
    const iw = W - L - R, ih = H - T - B;
    const maxV = Math.max(5, ...trend.map((t) => t.vulns));
    const step = trend.length > 1 ? iw / (trend.length - 1) : 0;
    const x = (i) => L + (trend.length > 1 ? i * step : iw / 2);
    const y = (score) => T + ih - (score / 100) * ih;
    const barW = Math.max(4, Math.min(22, iw / trend.length - 6));

    let grid = "";
    [0, 25, 50, 75, 100].forEach((v) => {
        grid += `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
    });
    const bars = trend.map((t, i) => {
        const h = (t.vulns / maxV) * ih * 0.6;
        return `<rect class="bar" x="${x(i) - barW / 2}" y="${T + ih - h}" width="${barW}" height="${h}" rx="2"><title>${t.vulns} bulgu</title></rect>`;
    }).join("");
    const pts = trend.map((t, i) => `${x(i)},${y(t.score)}`);
    const area = `M${x(0)},${T + ih} L${pts.join(" L")} L${x(trend.length - 1)},${T + ih} Z`;
    const dots = trend.map((t, i) =>
        `<circle class="pt" data-id="${t.scan_id}" cx="${x(i)}" cy="${y(t.score)}" r="4.5"><title>#${t.scan_id} ${esc(t.target)} — risk %${t.score} (${esc(t.time)})</title></circle>`).join("");
    const labelEvery = Math.ceil(trend.length / 6);
    // Tüm taramalar aynı gündeyse saat, değilse ay-gün göster
    const sameDay = trend[0].time.slice(0, 10) === trend[trend.length - 1].time.slice(0, 10);
    const label = (t) => (sameDay ? t.time.slice(11, 16) : t.time.slice(5, 10));
    const labels = trend.map((t, i) => (i % labelEvery === 0 || i === trend.length - 1)
        ? `<text x="${x(i)}" y="${H - 12}" text-anchor="middle">${esc(label(t))}</text>` : "").join("");

    box.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Risk trendi">
        <defs><linearGradient id="trendFill" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stop-color="var(--cyan)" stop-opacity=".35"/><stop offset="1" stop-color="var(--cyan)" stop-opacity="0"/>
        </linearGradient></defs>
        ${grid}<line class="axis" x1="${L}" x2="${W - R}" y1="${T + ih}" y2="${T + ih}"/>
        ${bars}<path class="area" d="${area}"/><polyline class="line" points="${pts.join(" ")}"/>${dots}${labels}
    </svg>`;
}

function renderStats(s) {
    setIndicators(s);
    RCFX.countUp($("sDomains"), s.domains_scanned);
    $("sScans").textContent = `${s.total_scans} tarama`;
    RCFX.countUp($("sVulns"), s.vulnerabilities);
    RCFX.countUp($("sCritical"), s.severity.critical);
    RCFX.countUp($("sHighRisk"), s.high_risk_targets);
    RCFX.countUp($("sActive"), s.active_scans);
    $("sOpen").textContent = `${s.open_ports} açık port`;
    RCFX.countUp($("sDb"), s.db_status === "ONLINE" ? "AKTİF" : "KOPUK");
    RCFX.sparkline($("spkScans"), s.trend.map((_, i) => i + 1));
    RCFX.sparkline($("spkVulns"), s.trend.map((t) => t.vulns));
    RCFX.sparkline($("spkRisk"), s.trend.map((t) => t.score));
    RCFX.sparkline($("spkOpen"), s.trend.map((t) => t.open));
    renderHeatmap(s.activity || []);
    renderBell(s.events);

    const postureColor = riskColor(s.avg_risk);
    donut($("postureDonut"), [{ value: s.avg_risk, color: postureColor }, { value: 100 - s.avg_risk, color: "transparent" }],
        s.posture ? `${s.avg_risk}` : "—", s.posture ? "ORT. RİSK" : "VERİ YOK", postureColor);
    const segs = ["critical", "high", "medium", "low"].map((k) => ({ key: k, value: s.severity[k], color: SEV_COLOR[k] }));
    donut($("severityDonut"), segs, String(s.vulnerabilities), "BULGU", "var(--text)");
    $("severityLegend").innerHTML = segs.map((g) =>
        `<li><span><i style="background:${g.color}"></i>${SEVERITY[g.key]}</span><b>${g.value}</b></li>`).join("")
        + `<li class="muted small"><span>Seviye</span><b>${esc(s.posture ? s.posture.label : "—")}</b></li>`;

    $("feed").innerHTML = s.events.length
        ? s.events.map((e) => `
            <li data-id="${e.scan_id}" style="--c:${SEV_COLOR[e.level] || "var(--green)"}">
                <span class="dot"></span><span>${esc(e.text)}</span>
                <span class="meta">${esc(e.time)} · ${esc(e.target)} · ${esc(e.kind === "scan" ? "SCAN" : (SEVERITY[e.level] || e.level).toUpperCase())}</span>
            </li>`).join("")
        : `<li class="empty">Henüz güvenlik olayı yok. Olay akışını doldurmak için hedef tarayın.</li>`;

    renderTrend(s.trend);

    const maxCount = Math.max(1, ...s.top_ports.map((p) => p.count));
    $("topPorts").innerHTML = s.top_ports.length
        ? s.top_ports.map((p) => `
            <div class="hbar"><span>${p.port}/${esc(p.service)}</span>
            <span class="track"><span class="fill" style="display:block;width:${(p.count / maxCount) * 100}%"></span></span>
            <b>${p.count}</b></div>`).join("")
        : `<div class="empty">Açık port verisi yok.</div>`;

    $("targetBoard").innerHTML = s.targets.length
        ? s.targets.map((t) => `
            <tr class="clickable" data-id="${t.scan_id}">
                <td>${esc(t.target)}</td><td>${esc(t.ip)}</td><td>${t.open}</td>
                <td class="${riskClass(t.score)}"><b>${t.score}</b></td>
                <td><span class="badge ${riskClass(t.score)}">${esc(t.level.label)}</span></td>
                <td class="muted">${esc(t.time)}</td>
            </tr>`).join("")
        : `<tr><td colspan="6" class="empty">Kayıt yok.</td></tr>`;
}

function renderHeatmap(days) {
    const total = days.reduce((a, d) => a + d.count, 0);
    const max = Math.max(1, ...days.map((d) => d.count));
    // İlk sütun pazartesi başlasın diye boş hücrelerle hizala
    const first = days.length ? (new Date(days[0].date + "T00:00:00").getDay() + 6) % 7 : 0;
    const pad = Array.from({ length: first }, () => '<i style="visibility:hidden"></i>').join("");
    $("heatmap").innerHTML = pad + days.map((d) => {
        const level = d.count ? Math.max(1, Math.ceil((d.count / max) * 4)) : 0;
        return `<i data-l="${level}" title="${esc(d.date)}: ${d.count} tarama"></i>`;
    }).join("");
    const active = days.filter((d) => d.count).length;
    $("activitySum").textContent = `Son 1 yıl: ${total} tarama · ${active} aktif gün`;
}

let unseenEvents = 0;
let unseenAlerts = 0;

function updateBellCount() {
    const unseen = unseenEvents + unseenAlerts;
    $("bellCount").hidden = !unseen;
    $("bellCount").textContent = unseen > 9 ? "9+" : unseen;
    $("bellBtn").classList.toggle("ring", unseen > 0);
}

async function loadAlerts() {
    try {
        const data = await api("/api/alerts?limit=8");
        unseenAlerts = data.unseen;
        $("bellAlerts").innerHTML = data.alerts.length
            ? data.alerts.map((a) => `
                <li ${a.scan_id ? `data-id="${a.scan_id}"` : ""} style="--c:${SEV_COLOR[a.level] || "var(--muted)"}" class="${a.seen ? "" : "unseen"}">
                    <span class="dot"></span><span>${esc(a.title)}</span>
                    <span class="meta">${esc(a.created_at.slice(5, 16))} · ${esc(a.target)}</span>
                </li>`).join("")
            : `<li class="empty">İzleme alarmı yok. <a href="#monitors">Görev ekleyin</a>.</li>`;
        updateBellCount();
    } catch { /* yoksay */ }
}

function renderBell(events) {
    bellEvents = events.filter((e) => e.kind !== "scan" && (e.level === "critical" || e.level === "high"));
    let seen = 0;
    try { seen = Number(localStorage.getItem("rc-bell-seen") || 0); } catch { /* yoksay */ }
    const newest = bellEvents.reduce((m, e) => Math.max(m, e.scan_id), 0);
    unseenEvents = bellEvents.filter((e) => e.scan_id > seen).length;
    updateBellCount();
    $("bellBtn").dataset.newest = newest;
    $("bellList").innerHTML = bellEvents.length
        ? bellEvents.slice(0, 12).map((e) => `
            <li data-id="${e.scan_id}" style="--c:${SEV_COLOR[e.level]}">
                <span class="dot"></span><span>${esc(e.text)}</span>
                <span class="meta">${esc(e.time)} · ${esc(e.target)}</span>
            </li>`).join("")
        : `<li class="empty">Kritik veya yüksek olay yok.</li>`;
}

async function loadStats() {
    try {
        renderStats(await api("/api/stats"));
    } catch (err) {
        $("indGateway").classList.add("off");
        $("indGateway").textContent = "AĞ GEÇİDİ: KOPUK";
    }
}

// ------------------------------------------------------------------ tarama
function log(message, type = "info") {
    const term = $("terminal");
    const time = new Date().toLocaleTimeString("tr-TR", { hour12: false });
    const line = document.createElement("div");
    line.className = `log ${type}`;
    line.innerHTML = `<span class="time">[${time}]</span>${esc(message)}`;
    term.appendChild(line);
    term.scrollTop = term.scrollHeight;
}

function scanDefaults() {
    try {
        return { mode: "common", max: 1024, timeout: 1, plugins: true, ...JSON.parse(localStorage.getItem(DEFAULTS_KEY) || "{}") };
    } catch {
        return { mode: "common", max: 1024, timeout: 1, plugins: true };
    }
}

function applyScanDefaults() {
    const d = scanDefaults();
    $("mode").value = d.mode;
    $("max_port").value = d.max;
    $("timeout").value = d.timeout;
    $("usePlugins").checked = d.plugins;
    $("maxPortField").hidden = d.mode !== "range";
    applyPlanLimits();
}

async function startScan(event) {
    event?.preventDefault();
    const target = $("target").value.trim();
    if (!target) return;

    const body = { target, plugins: $("usePlugins").checked, udp: $("useUdp").checked, timeout: parseFloat($("timeout").value) || 1 };
    if ($("mode").value === "range") body.max_port = parseInt($("max_port").value, 10);

    const btn = $("scanBtn");
    btn.disabled = true;
    btn.textContent = "TARANIYOR...";
    $("indEngine").textContent = "MOTOR: MEŞGUL";
    radarStart(target, body.max_port || 27);

    const scope = body.max_port ? `1-${body.max_port}` : "yaygın portlar";
    log(`Hedef: ${target} (${scope}, zaman aşımı ${body.timeout} sn)`, "warn");
    log("Asenkron TCP motoru başlatıldı...");

    try {
        const data = await api("/api/scan", { method: "POST", body });
        log(`Çözümlenen IP: ${data.resolved_ip}`, "ok");
        data.analysis.forEach((p) => log(`AÇIK  ${p.port}/tcp  ${p.service}${p.banner ? "  →  " + p.banner : ""}`, "ok"));
        data.cve_alerts.forEach((a) => log(a, "err"));
        if (data.findings.length) log(`Eklentiler ${data.findings.length} bulgu üretti.`, "warn");
        log(`Tarama bitti: ${data.total_open} açık port, risk %${data.overall_risk}, ${data.duration} sn. Rapor #${data.scan_id}`, "ok");
        renderResult(data);
        radarDone(data);
        toast(`Tarama tamamlandı — risk %${data.overall_risk}`);
        loadSubscription();
        setTimeout(() => go("results"), 1600);
    } catch (err) {
        log(`Hata: ${err.message}`, "err");
        toast(err.message, "err");
        radarDone(null, err.message);
    } finally {
        btn.disabled = false;
        btn.textContent = "TARAMAYI BAŞLAT";
        $("indEngine").textContent = "MOTOR: HAZIR";
    }
}

function radarStart(target, portCount) {
    const radar = $("radar");
    radar.querySelectorAll(".blip").forEach((b) => b.remove());
    radar.classList.add("active");
    const t0 = Date.now();
    const update = () => {
        $("radarStatus").innerHTML = `TARANIYOR<small>${esc(target)} · ${portCount} port · ${((Date.now() - t0) / 1000).toFixed(1)} sn</small>`;
    };
    update();
    clearInterval(scanTimer);
    scanTimer = setInterval(update, 100);
}

function radarDone(data, error) {
    clearInterval(scanTimer);
    const radar = $("radar");
    radar.classList.remove("active");
    if (!data) {
        $("radarStatus").innerHTML = `<span style="color:var(--red)">BAŞARISIZ</span><small>${esc(error || "")}</small>`;
        return;
    }
    // Açık portlar radarda risk renginde parlayan noktalar olarak belirir
    data.analysis.forEach((p, i) => {
        const angle = (i / Math.max(1, data.analysis.length)) * Math.PI * 2 + 0.4;
        const dist = 22 + (p.port % 17) * 1.4;
        const blip = document.createElement("span");
        blip.className = "blip";
        blip.title = `${p.port}/${p.service}`;
        blip.style.left = `${50 + Math.cos(angle) * dist}%`;
        blip.style.top = `${50 + Math.sin(angle) * dist}%`;
        blip.style.setProperty("--c", riskColor(p.risk));
        blip.style.animationDelay = `${i * 0.12}s`;
        radar.appendChild(blip);
    });
    $("radarStatus").innerHTML = `<span style="color:${riskColor(data.overall_risk)}">TAMAMLANDI · RİSK %${data.overall_risk}</span><small>${data.total_open} açık port · ${data.duration} sn</small>`;
}

async function loadRecentTargets() {
    try {
        const rows = await api("/api/history?limit=30");
        const targets = [...new Set(rows.map((r) => r.target))].slice(0, 6);
        $("recentTargets").innerHTML = targets.map((t) => `<button type="button" class="chip" data-target="${esc(t)}">${esc(t)}</button>`).join("");
    } catch { /* yoksay */ }
}

async function loadPlugins() {
    try {
        const list = await api("/api/plugins");
        const active = list.filter((p) => p.enabled).map((p) => p.name);
        $("pluginInfo").textContent = active.length
            ? `Etkin eklentiler: ${active.join(", ")} (ayar: proje kökündeki "plugins" dosyası)`
            : `Etkin eklenti yok. Proje kökündeki "plugins" dosyasına eklenti adı yazarak açabilirsiniz.`;
    } catch {
        $("pluginInfo").textContent = "";
    }
}

// ------------------------------------------------------------------ sonuçlar
function setGauge(score, label) {
    // 270°'lik yay: sol alttan sağ alta
    const r = 70, c = 2 * Math.PI * r, arc = c * 0.75;
    const color = riskColor(score);
    const ticks = Array.from({ length: 28 }, (_, i) => {
        const a = (135 + (i / 27) * 270) * Math.PI / 180;
        const on = i / 27 <= score / 100;
        return `<line x1="${85 + Math.cos(a) * 80}" y1="${85 + Math.sin(a) * 80}" x2="${85 + Math.cos(a) * 84}" y2="${85 + Math.sin(a) * 84}"
            stroke="${on ? color : "var(--line-2)"}" stroke-width="2" stroke-linecap="round"/>`;
    }).join("");
    $("gauge").innerHTML = `<svg class="gauge-svg" viewBox="0 0 170 170" role="img" aria-label="Risk skoru ${score}">
        ${ticks}
        <circle cx="85" cy="85" r="${r}" fill="none" stroke="var(--panel-2)" stroke-width="12" stroke-linecap="round"
            stroke-dasharray="${arc} ${c}" transform="rotate(135 85 85)"/>
        <circle class="arc" cx="85" cy="85" r="${r}" fill="none" stroke="${color}" stroke-width="12" stroke-linecap="round"
            stroke-dasharray="${arc} ${c}" stroke-dashoffset="${arc}" transform="rotate(135 85 85)"/>
        <text x="85" y="88" text-anchor="middle" font-size="34" font-weight="800" style="fill:${color}">${score}</text>
        <text x="85" y="108" text-anchor="middle" font-size="9" style="fill:var(--muted)">${esc(label || "RİSK SKORU")}</text>
        <text x="46" y="150" text-anchor="middle" font-size="8" style="fill:var(--muted)">0</text>
        <text x="124" y="150" text-anchor="middle" font-size="8" style="fill:var(--muted)">100</text>
    </svg>`;
    // Yayın dolma animasyonu için bir sonraki karede ofseti değiştir
    requestAnimationFrame(() => requestAnimationFrame(() => {
        const el = $("gauge").querySelector(".arc");
        if (el) el.style.strokeDashoffset = arc * (1 - score / 100);
    }));
}

function renderList(el, items, emptyText) {
    el.innerHTML = items.length
        ? items.map((i) => `<li>${esc(i)}</li>`).join("")
        : `<li class="muted" style="list-style:none;margin-left:-18px">${esc(emptyText)}</li>`;
}

function renderResult(data) {
    currentReport = data;
    $("noResult").hidden = true;
    $("resultView").hidden = false;
    $("rScanId").textContent = `#${data.scan_id}`;
    setGauge(data.overall_risk, data.risk_level.label.toUpperCase());
    $("fTarget").textContent = data.target;
    $("fIp").textContent = data.resolved_ip;
    $("fOpen").textContent = `${data.total_open} / ${data.scanned_ports}`;
    $("fTime").textContent = `${data.duration} sn`;
    $("fDate").textContent = data.scan_time;
    $("fLevel").innerHTML = `<span class="badge ${riskClass(data.overall_risk)}">${esc(data.risk_level.label)}</span>`;

    $("results").innerHTML = data.analysis.length
        ? data.analysis.map((p) => `
            <tr>
                <td class="port">${p.port}/${esc(p.protocol.toLowerCase())}</td>
                <td>${esc(p.service)}</td>
                <td class="banner">${esc(p.banner) || "—"}</td>
                <td><span class="meter" style="--c:${riskColor(p.risk)}"><span class="bar"><i style="width:${p.risk}%"></i></span><b class="${riskClass(p.risk)}">%${p.risk}</b></span></td>
            </tr>`).join("")
        : `<tr><td colspan="4" class="empty">Açık port bulunamadı (veya güvenlik duvarı tarafından filtreleniyor).</td></tr>`;

    renderList($("cveList"), data.cve_alerts, "Bilinen bir zafiyet imzası tespit edilmedi.");
    renderList($("recList"), data.recommendations, "Ek bir öneri yok.");

    sevFilter = "all";
    renderFindings();
    REPORT_HOOKS.forEach((fn) => fn(data));
}

function renderFindings() {
    const all = currentReport?.findings || [];
    const counts = {};
    all.forEach((f) => { counts[f.severity] = (counts[f.severity] || 0) + 1; });
    $("sevFilter").innerHTML = all.length
        ? [["all", `Tümü (${all.length})`], ...SEVERITY_ORDER.filter((k) => counts[k]).map((k) => [k, `${SEVERITY[k]} (${counts[k]})`])]
            .map(([k, label]) => `<button type="button" class="chip${sevFilter === k ? " on" : ""}" data-sev="${k}">${esc(label)}</button>`).join("")
        : "";
    const sorted = all.filter((f) => sevFilter === "all" || f.severity === sevFilter).sort((a, b) =>
        SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.port - b.port);
    $("findings").innerHTML = sorted.length
        ? sorted.map((f) => `
            <tr>
                <td><span class="badge sev-${esc(f.severity)}">${esc(SEVERITY[f.severity] || f.severity)}</span></td>
                <td class="port">${f.port}${f.protocol === "udp" ? '<span class="muted small">/udp</span>' : ""}</td>
                <td>${esc(f.plugin === "udp" ? `UDP · ${f.service || ""}` : f.plugin)}</td>
                <td>${esc(f.title)}</td>
                <td class="banner">${esc(f.detail)}</td>
            </tr>`).join("")
        : `<tr><td colspan="5" class="empty">Eklenti bulgusu yok.</td></tr>`;
}

async function openScan(id, view = "results") {
    try {
        renderResult(await api(`/api/scans/${id}`));
        go(view);
    } catch (err) {
        toast(`Tarama #${id} açılamadı: ${err.message}`, "err");
    }
}

function previousScanOf(report) {
    return historyRows.find((r) => r.target === report.target && r.id < report.scan_id && r.has_report);
}

// ------------------------------------------------------------------ geçmiş
async function loadHistory() {
    try {
        const q = encodeURIComponent($("historySearch").value.trim());
        historyRows = await api(`/api/history?limit=200&q=${q}`);
    } catch {
        historyRows = [];
    }
    $("history").innerHTML = historyRows.length
        ? historyRows.map((r) => `
            <tr class="${r.has_report ? "clickable" : ""}${currentReport?.scan_id === r.id ? " active" : ""}" data-id="${r.id}"
                ${r.has_report ? "" : 'title="Bu kayıt eski sürümden, detay raporu yok"'}>
                <td><input type="checkbox" class="cmp" value="${r.id}" ${r.has_report ? "" : "disabled"} aria-label="Karşılaştırma için seç"></td>
                <td>${r.id}</td>
                <td>${esc(r.scan_time)}</td>
                <td>${esc(r.target)}</td>
                <td>${esc(r.ip_address)}</td>
                <td>${r.open_count}</td>
                <td class="${riskClass(r.risk_score)}"><b>${r.risk_score}</b></td>
                <td>${esc(r.risk_level)}</td>
                <td><button type="button" class="btn sm danger del" data-id="${r.id}" title="Sil">✕</button></td>
            </tr>`).join("")
        : `<tr><td colspan="9" class="empty">Kayıt yok.</td></tr>`;
    updateCompareButton();
}

function updateCompareButton() {
    $("compareSelected").disabled = document.querySelectorAll("#history .cmp:checked").length !== 2;
}

// ------------------------------------------------------------------ karşılaştırma
function scanOption(r) {
    return `<option value="${r.id}">#${r.id} · ${esc(r.target)} · ${esc(r.scan_time)} · risk ${r.risk_score}</option>`;
}

function fillCompareSelects(oldId, newId) {
    const rows = historyRows.filter((r) => r.has_report);
    const opts = rows.map(scanOption).join("");
    $("cmpOld").innerHTML = opts;
    $("cmpNew").innerHTML = opts;
    if (newId) $("cmpNew").value = newId;
    else if (rows[0]) $("cmpNew").value = rows[0].id;
    if (oldId) $("cmpOld").value = oldId;
    else {
        const newest = rows.find((r) => r.id === Number($("cmpNew").value));
        const prev = newest && rows.find((r) => r.target === newest.target && r.id < newest.id);
        if (prev) $("cmpOld").value = prev.id;
        else if (rows[1]) $("cmpOld").value = rows[1].id;
    }
}

function portRows(list, cls, sign) {
    return list.length
        ? list.map((p) => `<li class="${cls}">${sign} ${p.port}/${esc(p.service)} ${p.banner ? `<span class="muted">${esc(p.banner)}</span>` : ""}</li>`).join("")
        : `<li class="muted" style="list-style:none;margin-left:-18px">—</li>`;
}

async function runCompare(oldId, newId) {
    if (!oldId || !newId) return;
    if (oldId === newId) {
        $("diffOut").innerHTML = `<div class="empty">Farklı iki tarama seçin.</div>`;
        return;
    }
    try {
        const [a, b] = Number(oldId) < Number(newId) ? [oldId, newId] : [newId, oldId];
        const d = await api(`/api/compare?old=${a}&new=${b}`);
        const delta = d.risk_delta;
        const findingLi = (f) => `<li>[${esc(SEVERITY[f.severity] || f.severity)}] ${f.port}: ${esc(f.title)}</li>`;
        const listOr = (arr, fn) => arr.length ? arr.map(fn).join("") : `<li class="muted" style="list-style:none;margin-left:-18px">—</li>`;
        $("diffOut").innerHTML = `
            ${d.same_target ? "" : `<div class="form-error" style="margin-bottom:12px">Uyarı: farklı hedefler karşılaştırılıyor (${esc(d.old.target)} ↔ ${esc(d.new.target)}).</div>`}
            <div class="muted small">#${d.old.scan_id} (${esc(d.old.scan_time)}) → #${d.new.scan_id} (${esc(d.new.scan_time)})</div>
            <div class="diff-summary">
                <div class="diff-item"><span class="muted small">Risk değişimi</span><b class="${delta > 0 ? "delta-up" : delta < 0 ? "delta-down" : ""}">${delta > 0 ? "+" : ""}${delta}</b><span class="small">${d.old.overall_risk} → ${d.new.overall_risk}</span></div>
                <div class="diff-item"><span class="muted small">Yeni açılan</span><b class="plus">${d.opened.length}</b></div>
                <div class="diff-item"><span class="muted small">Kapanan</span><b class="minus">${d.closed.length}</b></div>
                <div class="diff-item"><span class="muted small">Sürümü değişen</span><b>${d.changed.length}</b></div>
                <div class="diff-item"><span class="muted small">Değişmeyen</span><b>${d.unchanged}</b></div>
            </div>
            <div class="diff-cols">
                <div><h4 class="plus">▲ YENİ AÇILAN PORTLAR</h4><ul class="list">${portRows(d.opened, "plus", "+")}</ul></div>
                <div><h4 class="minus">▼ KAPANAN PORTLAR</h4><ul class="list">${portRows(d.closed, "minus", "−")}</ul></div>
                <div><h4>~ SÜRÜMÜ DEĞİŞEN</h4><ul class="list">${listOr(d.changed, (c) => `<li>${c.port}/${esc(c.service)}: <span class="muted">${esc(c.old_banner || "—")}</span> → ${esc(c.new_banner || "—")}</li>`)}</ul></div>
                <div><h4 class="plus">+ YENİ BULGULAR / CVE</h4><ul class="list">${listOr(d.new_cves, (c) => `<li class="plus">${esc(c)}</li>`)}${d.new_findings.map(findingLi).join("")}</ul></div>
                <div><h4 class="minus">− ÇÖZÜLEN BULGULAR / CVE</h4><ul class="list">${listOr(d.resolved_cves, (c) => `<li class="minus">${esc(c)}</li>`)}${d.resolved_findings.map(findingLi).join("")}</ul></div>
            </div>`;
    } catch (err) {
        $("diffOut").innerHTML = `<div class="form-error">${esc(err.message)}</div>`;
    }
}

// ------------------------------------------------------------------ ağ haritası
function fillMapSelect() {
    const rows = historyRows.filter((r) => r.has_report);
    $("mapSelect").innerHTML = rows.map(scanOption).join("");
    const id = currentReport?.scan_id || rows[0]?.id;
    if (id) {
        $("mapSelect").value = id;
        drawMap(Number(id));
    } else {
        $("mapOut").innerHTML = `<div class="empty">Haritalanacak tarama yok.</div>`;
    }
}

async function drawMap(id) {
    let r = currentReport;
    if (!r || r.scan_id !== id) {
        try { r = await api(`/api/scans/${id}`); } catch (err) { toast(err.message, "err"); return; }
    }
    const W = 800, H = 520, cx = 470, cy = 260;
    const ports = r.analysis;
    const hot = new Set([
        ...r.cve_alerts.map((a) => Number((a.match(/Port (\d+)/) || [])[1])),
        ...(r.findings || []).filter((f) => f.severity === "high").map((f) => f.port),
    ]);
    const findingCount = {};
    (r.findings || []).forEach((f) => { findingCount[f.port] = (findingCount[f.port] || 0) + 1; });
    const radius = ports.length > 10 ? 210 : 180;
    const color = riskColor;

    let links = `<line class="link" x1="90" y1="${cy}" x2="${cx - 46}" y2="${cy}" stroke-dasharray="6 5"/>`;
    let nodes = "";
    ports.forEach((p, i) => {
        const angle = (2 * Math.PI * i) / Math.max(ports.length, 1) - Math.PI / 2;
        const x = cx + radius * Math.cos(angle), y = cy + radius * Math.sin(angle);
        links += `<line class="link ${hot.has(p.port) ? "hot" : ""}" data-port="${p.port}" x1="${cx}" y1="${cy}" x2="${x}" y2="${y}"/>`;
        const n = findingCount[p.port];
        nodes += `<g class="node port" data-port="${p.port}" tabindex="0" style="animation-delay:${i * 0.06}s"><title>${p.port}/${esc(p.service)} — risk %${p.risk}</title>
            <circle class="body" cx="${x}" cy="${y}" r="24" fill="var(--panel-solid)" stroke="${color(p.risk)}" stroke-width="2"/>
            <text x="${x}" y="${y + 4}" font-weight="700">${p.port}</text>
            <text class="sub" x="${x}" y="${y + 40}">${esc(p.service)}</text>
            ${n ? `<circle cx="${x + 18}" cy="${y - 18}" r="9" fill="var(--pink)"/><text x="${x + 18}" y="${y - 14}" font-size="10" style="fill:#fff">${n}</text>` : ""}
        </g>`;
    });

    $("mapOut").innerHTML = `<svg class="netmap" viewBox="0 0 ${W} ${H}" role="img" aria-label="Ağ haritası">
        <circle class="ring" cx="${cx}" cy="${cy}" r="${radius}"/>
        ${links}
        <g class="node"><circle cx="60" cy="${cy}" r="30" fill="var(--panel-solid)" stroke="var(--violet)" stroke-width="2"/>
            <text x="60" y="${cy + 4}" font-weight="700">RC</text><text class="sub" x="60" y="${cy + 48}">KAYNAK</text></g>
        <g class="node"><circle cx="${cx}" cy="${cy}" r="46" fill="var(--panel-solid)" stroke="${color(r.overall_risk)}" stroke-width="2"/>
            <text x="${cx}" y="${cy - 4}" font-weight="700">${esc(r.target.length > 16 ? r.target.slice(0, 15) + "…" : r.target)}</text>
            <text class="sub" x="${cx}" y="${cy + 12}">${esc(r.resolved_ip)}</text>
            <text class="sub" x="${cx}" y="${cy + 26}">risk %${r.overall_risk}</text></g>
        ${nodes}
        ${ports.length ? "" : `<text class="sub" x="${cx}" y="${cy + 80}">Açık port bulunamadı</text>`}
    </svg>`;
    mapReport = r;
    showMapDetail(null);
}

let mapReport = null;

function showMapDetail(port) {
    const svg = $("mapOut").querySelector(".netmap");
    svg?.classList.toggle("focus", port !== null);
    svg?.querySelectorAll("[data-port]").forEach((el) => el.classList.toggle("sel", Number(el.dataset.port) === port));
    const r = mapReport;
    if (!r) return;
    if (port === null) {
        $("mapDetail").innerHTML = `
            <h4>${esc(r.target)}</h4>
            <dl><dt>IP</dt><dd>${esc(r.resolved_ip)}</dd><dt>Açık port</dt><dd>${r.total_open}</dd>
                <dt>Risk</dt><dd><span class="badge ${riskClass(r.overall_risk)}">%${r.overall_risk} · ${esc(r.risk_level.label)}</span></dd>
                <dt>CVE</dt><dd>${r.cve_alerts.length}</dd><dt>Bulgu</dt><dd>${(r.findings || []).length}</dd></dl>
            <span class="muted small">Ayrıntı için bir port düğümüne tıklayın.</span>`;
        return;
    }
    const p = r.analysis.find((x) => x.port === port);
    const cves = r.cve_alerts.filter((a) => a.includes(`[Port ${port}]`));
    const findings = (r.findings || []).filter((f) => f.port === port);
    $("mapDetail").innerHTML = `
        <h4>${p.port}/${esc(p.service)}</h4>
        <dl><dt>Risk</dt><dd><span class="meter" style="--c:${riskColor(p.risk)}"><span class="bar"><i style="width:${p.risk}%"></i></span><b>%${p.risk}</b></span></dd>
            <dt>Banner</dt><dd class="mono">${esc(p.banner) || "—"}</dd></dl>
        ${cves.length ? `<ul class="list" style="color:var(--red)">${cves.map((c) => `<li>${esc(c.replace(/^\[Port \d+\] /, ""))}</li>`).join("")}</ul>` : ""}
        ${findings.length ? `<ul class="list">${findings.map((f) => `<li><span class="badge sev-${esc(f.severity)}">${esc(SEVERITY[f.severity] || f.severity)}</span> ${esc(f.title)}</li>`).join("")}</ul>` : ""}
        ${!cves.length && !findings.length ? `<span class="muted small">Bu port için ek bulgu yok.</span>` : ""}
        <p style="margin:12px 0 0"><button type="button" class="btn sm" id="mapBack">HEDEF ÖZETİ</button></p>`;
}

// ------------------------------------------------------------------ abonelik
let subscription = null;
let planCatalog = null;
let billingPeriod = "monthly";
let pendingCheckout = null;
const FEATURE_ROWS = [
    ["Günlük tarama", (p) => p.daily_scans ? p.daily_scans.toLocaleString("tr-TR") : "Sınırsız"],
    ["Dakikalık tarama", (p) => p.per_minute ? p.per_minute : "Sınırsız"],
    ["Port aralığı", (p) => `1–${p.max_port.toLocaleString("tr-TR")}`],
    ["Eklentiler (HTTP / TLS)", (p) => p.plugins],
    ["PDF ve CSV rapor", (p) => p.exports],
    ["Tarama karşılaştırma", (p) => p.compare],
    ["API anahtarı", (p) => p.api],
    ["Doğrulanmış hedef", (p) => p.targets ? p.targets : "Sınırsız"],
    ["Pasif keşif (CT / DNS)", (p) => p.recon],
    ["Sürekli izleme", (p) => p.monitoring ? (p.monitors ? `${p.monitors} görev` : "Sınırsız") : false],
    ["Saatlik izleme", (p) => p.hourly],
    ["AI Analist", (p) => p.ai ? (p.ai_daily ? `${p.ai_daily} / gün` : "Sınırsız") : false],
];


function money(value, currency = "TRY") {
    const whole = currency === "TRY" || currency === "JPY" || Number(value) % 1 === 0;
    try {
        return new Intl.NumberFormat("tr-TR", { style: "currency", currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }).format(value);
    } catch {
        return `${Number(value).toLocaleString("tr-TR")} ${currency}`;
    }
}

// Bölgesel fiyat: bölge yalnızca IP adresinden belirlenir (Türkiye TL, yurt dışı EUR); kullanıcı seçemez
function priceOf(planId, yearly) {
    const pr = planCatalog.pricing;
    return { value: pr.prices[planId][yearly ? "yearly" : "monthly"], currency: pr.currency };
}

function currentPlan() {
    return subscription?.plan || { id: "free", name: "Free", level: 1, max_port: 100, plugins: false, exports: false, compare: false, api: false, daily_scans: 5 };
}

function planAllows(feature) {
    return Boolean(currentPlan()[feature]);
}

function showUpgrade(text) {
    lastUpgrade = { text, at: Date.now() };
    $("upgradeText").textContent = text;
    openModal("upgradeModal");
}

function applySubscription(sub) {
    if (!sub) return;
    subscription = sub;
    const plan = sub.plan;
    $("planChip").textContent = plan.name.toUpperCase();
    $("planChip").dataset.level = plan.level;
    $("planChip").title = sub.admin ? "Sınırsız erişim" : "Abonelik planınız";
    $("quota").textContent = plan.daily_scans ? `${sub.usage.scans_today}/${plan.daily_scans}` : `${sub.usage.scans_today}/∞`;
    applyPlanLimits();
}

function applyPlanLimits() {
    const plan = currentPlan();
    const input = $("max_port");
    input.max = plan.max_port;
    if (Number(input.value) > plan.max_port) input.value = plan.max_port;
    $("usePlugins").disabled = !plan.plugins;
    if (!plan.plugins) $("usePlugins").checked = false;
    $("pluginsLock").hidden = plan.plugins;
    $("udpLock").hidden = plan.plugins;
    $("useUdp").disabled = !plan.plugins;
    if (!plan.plugins) $("useUdp").checked = false;
    for (const [id, feature] of [["exportCsv", "exports"], ["exportPdf", "exports"], ["diffPrev", "compare"]]) {
        $(id).classList.toggle("locked", !plan[feature]);
        $(id).title = plan[feature] ? "" : "Pro ve üzeri planlarda";
    }
    $("apiLock").hidden = plan.api;
    $("newToken").disabled = !plan.api;
}

async function loadSubscription() {
    try {
        me = await api("/api/me");
        applySubscription(me.subscription);
    } catch { /* yoksay */ }
}

async function loadPlans() {
    try {
        if (!planCatalog) {
            planCatalog = await api("/api/plans");
            renderRegionInfo();
        }
        const [billing, targets] = await Promise.all([api("/api/billing"), api("/api/targets")]);
        applySubscription(billing);
        renderSubSummary(billing);
        renderPlanCards();
        renderPayments(billing.payments);
        renderTargets(targets);
    } catch (err) {
        toast(err.message, "err");
    }
}

function renderSubSummary(b) {
    const plan = b.plan;
    const used = b.usage.scans_today;
    const pct = plan.daily_scans ? Math.min(100, (used / plan.daily_scans) * 100) : 4;
    const color = pct >= 90 ? "var(--red)" : pct >= 70 ? "var(--yellow)" : "var(--green)";
    $("subSummary").innerHTML = `
        <div class="sub-plan">
            <span class="muted small">ERİŞİM SEVİYESİ ${plan.level}</span>
            <b>${esc(plan.name)}</b>
            <span class="muted small">${esc(plan.tagline)}</span>
        </div>
        <dl class="facts">
            <dt>Ücret</dt><dd>${plan.price_monthly && planCatalog?.pricing.prices[plan.id]
                ? `${money(priceOf(plan.id, false).value, planCatalog.pricing.currency)} / ay` : b.admin ? "—" : "Ücretsiz"}</dd>
            <dt>Yenileme</dt><dd>${b.expires ? esc(b.expires.slice(0, 10)) : "—"}${b.expired ? ' <span class="badge sev-high">SÜRESİ DOLDU</span>' : ""}</dd>
            <dt>Bugünkü tarama</dt><dd><span class="meter" style="--c:${color}"><span class="bar"><i style="width:${pct}%"></i></span><b>${used} / ${plan.daily_scans || "∞"}</b></span></dd>
            <dt>Port aralığı</dt><dd>1–${plan.max_port.toLocaleString("tr-TR")}</dd>
        </dl>
        <div class="actions">
            ${b.admin ? '<span class="badge admin-badge">SINIRSIZ ERİŞİM</span>'
                : plan.id !== "free" ? '<button type="button" class="btn danger sm" id="cancelPlan">ABONELİĞİ İPTAL ET</button>' : ""}
        </div>`;
}

function renderPlanCards() {
    const plans = planCatalog.plans;
    const cur = currentPlan();
    $("planGrid").innerHTML = plans.map((p) => {
        const { value: price, currency } = priceOf(p.id, billingPeriod === "yearly");
        const isCur = p.id === cur.id;
        const action = isCur ? '<button type="button" class="btn block" disabled>MEVCUT PLAN</button>'
            : cur.id === "admin" ? '<button type="button" class="btn block" disabled>SINIRSIZ HESAP</button>'
            : planCatalog.payment_mode === "off" && p.price_monthly > 0 ? '<button type="button" class="btn block" disabled title="Ödeme altyapısı hazırlanıyor">ÇOK YAKINDA</button>'
            : `<button type="button" class="btn block ${p.level > cur.level ? "primary" : ""}" data-plan="${p.id}">${p.level > cur.level ? "YÜKSELT" : "BU PLANA GEÇ"}</button>`;
        return `
        <article class="plan-card${isCur ? " current" : ""}${p.id === "pro_max" ? " featured" : ""}">
            ${p.id === "pro_max" ? '<span class="plan-flag">EN ÇOK TERCİH EDİLEN</span>' : ""}
            <span class="plan-level">SEVİYE ${p.level}</span>
            <h4>${esc(p.name)}</h4>
            <p class="muted small">${esc(p.tagline)}</p>
            <div class="plan-price">${money(price, currency)}<small>${p.price_monthly ? (billingPeriod === "yearly" ? " / yıl" : " / ay") : ""}</small></div>
            ${billingPeriod === "yearly" && p.price_monthly ? `<span class="muted small">aylık ${money(Math.round((price / 12) * 100) / 100, currency)} karşılığı</span>` : '<span class="muted small">&nbsp;</span>'}
            <ul class="plan-feats">
                ${FEATURE_ROWS.map(([label, fn]) => {
                    const v = fn(p);
                    return `<li class="${v === false ? "off" : ""}"><span>${label}</span><b>${v === true ? "✓" : v === false ? "—" : esc(v)}</b></li>`;
                }).join("")}
            </ul>
            ${action}
        </article>`;
    }).join("");
    $("planTableHead").innerHTML = `<tr><th>Özellik</th>${plans.map((p) => `<th${p.id === cur.id ? ' class="cur"' : ""}>${esc(p.name)}</th>`).join("")}</tr>`;
    $("planTable").innerHTML = [["Aylık ücret", (p) => money(priceOf(p.id, false).value, planCatalog.pricing.currency)],
        ["Yıllık ücret", (p) => money(priceOf(p.id, true).value, planCatalog.pricing.currency)], ...FEATURE_ROWS]
        .map(([label, fn]) => `<tr><td>${label}</td>${plans.map((p) => {
            const v = fn(p);
            return `<td${p.id === cur.id ? ' class="cur"' : ""}>${v === true ? "✓" : v === false ? '<span class="muted">—</span>' : esc(v)}</td>`;
        }).join("")}</tr>`).join("");
}

function renderRegionInfo() {
    const pr = planCatalog.pricing;
    $("regionInfo").innerHTML = `<span class="muted small">BÖLGE</span> <b>${esc(pr.name)} · ${esc(pr.currency)}</b>`
        + ` <span class="muted small">(IP adresinize göre)</span>`;
    $("regionInfo").title = pr.currency === "TRY"
        ? "Fiyat bölgesi IP adresinize göre otomatik belirlenir."
        : `Fiyat bölgesi IP adresinize göre otomatik belirlenir. 1 ${pr.currency} = ${pr.rate.toFixed(2)} TL · kaynak: ${pr.rate_source}`;
    const tag = $("demoTag");
    tag.hidden = planCatalog.payment_mode === "paytr";
    tag.textContent = { off: "ÜCRETLİ PLANLAR ÇOK YAKINDA", bank: "ÖDEME: HAVALE / EFT · ONAY SONRASI PLAN AÇILIR" }[planCatalog.payment_mode]
        || "DEMO ÖDEME MODU · KART BİLGİSİ ALINMAZ";
}

const PAY_STATUS = { paid: ["ÖDENDİ", "risk-low"], pending: ["BEKLİYOR", "sev-medium"], failed: ["BAŞARISIZ", "sev-high"], demo: ["DEMO", "sev-info"] };
function payBadge(status) {
    const [label, cls] = PAY_STATUS[status] || [String(status).toUpperCase(), "sev-info"];
    return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function renderPayments(list) {
    $("paymentList").innerHTML = list.length
        ? list.map((p) => `<tr><td>${p.id}</td><td>${esc(p.created_at)}</td><td>${esc(planCatalog.plans.find((x) => x.id === p.plan)?.name || p.plan)}</td>
            <td>${p.period === "yearly" ? "Yıllık" : "Aylık"}</td><td>${money(p.amount, p.currency || "TRY")}${p.country && p.country !== "TR" ? ` <span class="muted small">${esc(p.country)}</span>` : ""}</td><td>${payBadge(p.status)}${p.provider === "bank" && p.status === "pending" ? `<br><span class="muted small">Havale bekleniyor · Ref: <b>${esc(p.merchant_oid || "")}</b></span>` : ""}</td></tr>`).join("")
        : '<tr><td colspan="6" class="empty">Kayıt yok.</td></tr>';
}

function renderTargets(t) {
    $("targetCount").textContent = `${t.targets.length} / ${t.limit || "∞"}`;
    $("verifyMode").textContent = t.required ? "Bu sunucuda doğrulama ZORUNLU" : "Bu sunucuda doğrulama isteğe bağlı";
    $("targetList").innerHTML = t.targets.length
        ? t.targets.map((x) => `
            <div class="target-row">
                <div class="target-head">
                    <b>${esc(x.host)}</b>
                    ${x.verified_at ? `<span class="badge risk-low">DOĞRULANDI · ${esc({ dns: "DNS", file: "DOSYA", email: "KURUMSAL E-POSTA" }[x.method] || "—")}</span>` : '<span class="badge sev-medium">BEKLİYOR</span>'}
                    ${x.verified_at && x.method !== "file" ? '<span class="muted small">alt alan adları dahil</span>' : ""}
                    <span class="actions" style="margin-left:auto">
                        ${x.verified_at ? "" : `<button type="button" class="btn sm primary" data-verify="${x.id}">DOĞRULA</button>`}
                        ${x.verified_at && t.org_share ? `<button type="button" class="btn sm" data-share="${x.id}" data-shared="${x.org_id ? 1 : 0}">${x.org_id ? "PAYLAŞIMI KALDIR" : "ŞİRKETLE PAYLAŞ"}</button>` : ""}
                        <button type="button" class="btn sm danger" data-untarget="${x.id}">SİL</button>
                    </span>
                </div>
                ${x.verified_at ? "" : `
                <div class="target-help">
                    <div><span class="muted small">YÖNTEM 1 · DNS TXT KAYDI</span><code>${esc(x.host)}  TXT  "${esc(x.token)}"</code></div>
                    <div><span class="muted small">YÖNTEM 2 · DOĞRULAMA DOSYASI</span><code>http(s)://${esc(x.host)}${esc(t.well_known)}  →  ${esc(x.token)}</code></div>
                </div>`}
            </div>`).join("")
        : '<div class="empty">Henüz hedef eklenmedi.</div>';
    renderEmailDomain(t.email_domain);
    const verified = t.targets.filter((x) => x.verified_at).map((x) => x.host);
    $("batchScanBox").innerHTML = verified.length > 1
        ? `<div class="row-between"><span class="muted small">${verified.length} doğrulanmış hedef · çoklu tarama (en fazla 10, her biri kotanızdan düşer)</span>
           <button type="button" class="btn sm primary" id="batchScanBtn">HEPSİNİ TARA</button></div><div id="batchResult"></div>`
        : "";
    $("batchScanBox").dataset.hosts = JSON.stringify(verified.slice(0, 10));
    const box = document.getElementById("allowedTargets");
    if (box) {
        const list = t.always_allowed || [];
        box.innerHTML = list.length
            ? `<div class="target-help" style="margin-top:12px">
                 <span class="muted small">DOĞRULAMASIZ TARANABİLEN AÇIK TEST HEDEFLERİ (deneme / sunum için)</span>
                 <div class="allowed-tags">${list.map((h) => `<button type="button" class="chip" data-testtarget="${esc(h)}" title="Tarama sayfasında bu hedefi doldur">${esc(h)}</button>`).join("")}</div>
                 <span class="muted small">Bunlar sahipleri tarafından herkese açık biçimde taranmaya izin verilmiş test sunucularıdır.</span>
               </div>`
            : "";
    }
}

// Kurumsal e-posta ile alan adı yetkisi: ali@firma.com doğrulandıysa firma.com tek tıkla eklenir
function renderEmailDomain(ed) {
    const box = $("emailDomainBox");
    if (!box || !ed) return;
    const d = esc(ed.domain);
    let body;
    if (ed.claimed) {
        body = `<b>${d}</b> kurumsal e-postanızla doğrulandı. Bu alan adını ve alt alan adlarını (www.${d}, mail.${d}…) tarayabilirsiniz.`;
    } else if (!ed.eligible) {
        body = ed.reason === "free_mail"
            ? `E-postanız (<b>${esc(ed.email)}</b>) kişisel bir adres. Şirket alan adınızı otomatik açmak için <b>kurumsal e-postanızla</b> kayıt olun ya da aşağıdan DNS TXT kaydıyla doğrulayın.`
            : ed.reason === "restricted"
                ? `Kamu, eğitim ve askeri alan adları (<b>${d}</b>) e-postayla açılamaz; kurumun bilgi işlem birimiyle DNS TXT kaydı ekleyin.`
                : "E-posta adresinizden bir alan adı çıkarılamadı; aşağıdan DNS TXT kaydıyla doğrulayın.";
    } else if (!ed.verified) {
        body = `E-postanız <b>${esc(ed.email)}</b> henüz doğrulanmadı. Kurumsal <b>Google</b> veya <b>Microsoft</b> hesabınızla giriş yapın (ya da e-postanıza gelen kodu girin); ardından <b>${d}</b> alan adını tek tıkla ekleyebilirsiniz.`;
    } else {
        body = `Doğrulanmış kurumsal e-postanız (<b>${esc(ed.email)}</b>) sayesinde <b>${d}</b> alan adını DNS kaydı eklemeden hedeflerinize ekleyebilirsiniz.
            <label class="consent"><input type="checkbox" id="emailDomainConfirm"><span><b>${d}</b> alan adının yetkilisiyim veya bu sistemleri taramak için yazılı yetkim var. İşlem denetim kaydına yazılır.</span></label>
            <button type="button" class="btn sm primary" id="emailDomainClaim">${d} ALAN ADINI EKLE</button>`;
    }
    box.innerHTML = `<div class="target-help email-domain"><span class="muted small">KURUMSAL E-POSTA İLE DOĞRULAMA</span><div>${body}</div></div>`;
}

function openCheckout(planId) {
    const p = planCatalog.plans.find((x) => x.id === planId);
    const cur = currentPlan();
    const { value: price, currency } = priceOf(p.id, billingPeriod === "yearly");
    const det = planCatalog.detected;
    pendingCheckout = { plan: p.id, period: billingPeriod };
    $("checkoutTitle").textContent = p.level > cur.level ? `${p.name} planına yükselt` : `${p.name} planına geç`;
    $("checkoutBody").innerHTML = `
        <dl class="facts" style="margin-bottom:12px">
            <dt>Mevcut plan</dt><dd>${esc(cur.name)}</dd>
            <dt>Yeni plan</dt><dd><b>${esc(p.name)}</b> · Seviye ${p.level}</dd>
            <dt>Dönem</dt><dd>${p.price_monthly ? (billingPeriod === "yearly" ? "Yıllık (365 gün)" : "Aylık (30 gün)") : "—"}</dd>
            <dt>Tutar</dt><dd><b>${money(price, currency)}</b></dd>
            <dt>Bölge</dt><dd>${esc(det.name)} (IP adresinize göre)</dd>
        </dl>`;
    const mode = planCatalog.payment_mode;
    const real = (mode === "paytr" || mode === "bank") && p.price_monthly > 0;
    $("checkoutConsentRow").hidden = !real;
    $("checkoutConsent").checked = false;
    $("checkoutNote").textContent = !real
        ? "Demo ödeme modu: kart bilgisi istenmez ve saklanmaz, plan anında etkinleşir."
        : mode === "bank"
            ? "Ödeme havale / EFT ile alınır. Onayladığınızda IBAN ve size özel referans kodu gösterilir; ödemeniz hesaba geçip onaylanınca planınız açılır."
            : "Ödeme PayTR güvenli ödeme sayfasında alınır; kart bilgileriniz ReconClaw'a ulaşmaz ve saklanmaz. Plan, ödeme onaylanınca otomatik etkinleşir.";
    $("paytrBox").hidden = true;
    $("paytrBox").innerHTML = "";
    $("checkoutModal").querySelector(".shortcuts").classList.remove("wide");
    $("checkoutActions").hidden = false;
    $("checkoutConfirm").textContent = !real ? "ONAYLA" : mode === "bank" ? "HAVALE BİLGİLERİNİ AL" : "ÖDEMEYE GEÇ";
    openModal("checkoutModal");
}

// PayTR güvenli ödeme iFrame'i (yükseklik, PayTR'nin iframeResizer betiğiyle ayarlanır)
function showBank(r) {
    const box = $("paytrBox");
    const row = (label, value, copy) => `<div class="bank-row"><span class="muted small">${label}</span><b>${esc(value)}</b>${copy ? `<button type="button" class="btn sm" data-copy="${esc(label === "IBAN" ? value.replace(/\s/g, "") : value)}">KOPYALA</button>` : ""}</div>`;
    box.innerHTML = `<div class="bank-box">
        <p class="small">Aşağıdaki hesaba <b>${money(r.amount, r.currency)}</b> gönderin ve <b>açıklama alanına referans kodunu</b> yazın.
        Ödeme hesaba geçip onaylandığında <b>${esc(r.plan.name)}</b> planınız açılır ve e-posta ile bilgilendirilirsiniz.</p>
        ${row("ALICI", r.account_name, true)}
        ${r.bank_name ? row("BANKA", r.bank_name, false) : ""}
        ${row("IBAN", r.iban, true)}
        ${row("TUTAR", money(r.amount, r.currency), false)}
        ${row("REFERANS (AÇIKLAMA)", r.reference, true)}
        <p class="muted small">Referans kodu olmayan ödemeler eşleştirilemeyebilir. Bekleyen siparişiniz Abonelik → Ödeme geçmişi'nde görünür.</p>
    </div>`;
    box.hidden = false;
    box.closest(".shortcuts").classList.add("wide");
    $("checkoutActions").hidden = true;
    $("checkoutConsentRow").hidden = true;
}
$("paytrBox").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    try { await navigator.clipboard.writeText(b.dataset.copy); toast("Kopyalandı."); }
    catch { toast("Kopyalanamadı; elle seçip kopyalayın.", "err"); }
});

function showPaytr(r) {
    const box = $("paytrBox");
    box.innerHTML = "";
    const frame = document.createElement("iframe");
    frame.id = "paytriframe";
    frame.src = r.iframe_url;
    frame.title = "PayTR güvenli ödeme";
    frame.setAttribute("frameborder", "0");
    frame.setAttribute("scrolling", "no");
    box.appendChild(frame);
    box.hidden = false;
    box.closest(".shortcuts").classList.add("wide");
    $("checkoutActions").hidden = true;
    $("checkoutConsentRow").hidden = true;
    const resize = () => window.iFrameResize && window.iFrameResize({}, "#paytriframe");
    if (window.iFrameResize) resize();
    else if (r.resizer) {
        const s = document.createElement("script");
        s.src = r.resizer;
        s.onload = resize;
        document.head.appendChild(s);
    }
}

// ------------------------------------------------------------------ ayarlar
function markThemeSeg() {
    const pref = window.RCTheme.pref();
    document.querySelectorAll("#themeSeg button").forEach((b) => b.classList.toggle("on", b.dataset.themePref === pref));
    const accent = window.RCTheme.accent();
    document.querySelectorAll("#accentSwatches .swatch").forEach((b) => b.classList.toggle("on", b.dataset.accent === accent));
}

// ------------------------------------------------------------------ komut paleti & kısayollar
let paletteItems = [];
let paletteSel = 0;

function paletteSource() {
    const nav = Object.entries(VIEWS).map(([key, [title, sub, hint]], i) => ({
        group: "BÖLÜMLER", ico: `RC-${String(i).padStart(2, "0")}`, label: title, hint: hint || (i < 10 ? `${i}` : ""), keywords: sub,
        run: () => go(key),
    }));
    const actions = [
        { ico: "TRM", label: "Yeni tarama başlat", hint: "N", run: () => go("scan") },
        { ico: "TMA", label: "Temayı değiştir (karanlık / kâğıt)", hint: "T", run: () => window.RCTheme.toggle() },
        { ico: "RNK", label: "Vurgu rengini değiştir", run: () => {
            const list = window.RCTheme.accents;
            window.RCTheme.setAccent(list[(list.indexOf(window.RCTheme.accent()) + 1) % list.length]);
        } },
        { ico: "BRF", label: featuresVisible() ? "Özellik tanıtımını gizle" : "Özellik tanıtımını göster",
            run: () => { setFeatures(!featuresVisible()); go("overview"); } },
        ...(currentReport ? [
            { ico: "PDF", label: `PDF rapor: ${currentReport.target} #${currentReport.scan_id}`, run: () => $("exportPdf").click() },
            { ico: "CSV", label: `CSV indir: ${currentReport.target} #${currentReport.scan_id}`, run: () => $("exportCsv").click() },
            { ico: "KRŞ", label: "Son raporu öncekiyle karşılaştır", run: () => $("diffPrev").click() },
        ] : []),
        { ico: "KSY", label: "Klavye kısayolları", hint: "?", run: () => openModal("helpModal") },
        { ico: "ÇKŞ", label: "Çıkış yap", run: () => $("logoutBtn").click() },
    ].map((a) => ({ group: "KOMUTLAR", ...a }));
    const targets = [...new Set(historyRows.map((r) => r.target))].slice(0, 8).map((t) => ({
        group: "HEDEFİ TEKRAR TARA", ico: "HDF", label: t, run: () => { $("target").value = t; go("scan"); setTimeout(startScan, 120); },
    }));
    const scans = historyRows.filter((r) => r.has_report).slice(0, 15).map((r) => ({
        group: "RAPORLAR", ico: "DSY", label: `#${r.id} ${r.target}`, hint: `risk ${r.risk_score} · ${r.scan_time.slice(5, 16)}`,
        run: () => openScan(r.id),
    }));
    return [...nav, ...actions, ...targets, ...scans];
}

function renderPalette() {
    const q = $("paletteInput").value.trim().toLocaleLowerCase("tr");
    paletteItems = paletteSource().filter((it) => !q ||
        `${it.label} ${it.keywords || ""} ${it.group}`.toLocaleLowerCase("tr").includes(q));
    paletteSel = Math.min(paletteSel, Math.max(0, paletteItems.length - 1));
    let lastGroup = "";
    $("paletteList").innerHTML = paletteItems.length
        ? paletteItems.map((it, i) => {
            const head = it.group !== lastGroup ? `<li class="group">${esc(it.group)}</li>` : "";
            lastGroup = it.group;
            return `${head}<li class="item${i === paletteSel ? " sel" : ""}" data-i="${i}">
                <span class="ico">${it.ico}</span><span>${esc(it.label)}</span>${it.hint ? `<span class="hint">${esc(it.hint)}</span>` : ""}</li>`;
        }).join("")
        : `<li class="none">Sonuç yok. Tarama başlatmak için hedefi yazıp Enter'a basın.</li>`;
    $("paletteList").querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function openModal(id) {
    closeModals();
    $(id).hidden = false;
    if (id === "paletteModal") {
        $("paletteInput").value = "";
        paletteSel = 0;
        renderPalette();
        setTimeout(() => $("paletteInput").focus(), 20);
        if (!historyRows.length) loadHistory().then(renderPalette);
    }
}

function closeModals() {
    ["paletteModal", "helpModal", "checkoutModal", "upgradeModal", "shareModal"].forEach((id) => { $(id).hidden = true; });
    $("bellPop").hidden = true;
}

function runPalette(i) {
    const item = paletteItems[i];
    const q = $("paletteInput").value.trim();
    closeModals();
    if (item) item.run();
    else if (q) { $("target").value = q; go("scan"); }
}

function isTyping(e) {
    const t = e.target;
    return t.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(t.tagName);
}

function curlExample(token) {
    const origin = window.location.origin;
    $("curlExample").textContent =
`curl -X POST ${origin}/api/scan \\
  -H "Authorization: Bearer ${token || "rc_ANAHTARINIZ"}" \\
  -H "Content-Type: application/json" \\
  -d '{"target": "scanme.nmap.org", "udp": true}'

# SIEM: olaylarınızı NDJSON olarak çekin (Elastic / Splunk / Wazuh)
curl ${origin}/api/events?since=2026-01-01 \
  -H "Authorization: Bearer ${token || "rc_ANAHTARINIZ"}"`;
}

async function loadSettings() {
    markThemeSeg();
    const d = scanDefaults();
    $("defMode").value = d.mode;
    $("defMax").value = d.max;
    $("defTimeout").value = d.timeout;
    $("defPlugins").checked = d.plugins;
    curlExample();
    try {
        me = await api("/api/me");
        $("pName").value = me.name;
        $("pEmail").value = me.email;
        const methods = [...(me.has_password ? ["e-posta"] : []), ...me.providers];
        $("pProviders").innerHTML = methods.map((p) => `<span class="badge sev-info">${esc(p)}</span>`).join(" ");
        $("curPwField").hidden = !me.has_password;
        $("newPwLabel").textContent = me.has_password ? "Yeni parola" : "Parola belirle (e-posta ile giriş için)";
        $("sessionInfo").textContent = `Aktif oturum: ${me.sessions}`;
        $("revokeToken").disabled = !me.has_api_token;
        applySubscription(me.subscription);
        renderMyAudit(await api("/api/me/audit?limit=12"));
        loadTwoFactor();
        loadOrg();
    } catch (err) {
        toast(err.message, "err");
    }
}

function renderMyAudit(entries) {
    const warn = new Set(["login_failed", "token_create", "password_change"]);
    $("myAudit").innerHTML = entries.length
        ? entries.map((e) => `<li class="${warn.has(e.action) ? "warn" : ""}"><span>${esc(e.label)}${e.detail ? ` <span class="muted">· ${esc(e.detail)}</span>` : ""}</span>
            <span class="muted small">${esc(e.created_at)}${e.ip ? ` · ${esc(e.ip)}` : ""}</span></li>`).join("")
        : '<li class="empty">Kayıt yok.</li>';
}

// ------------------------------------------------------------------ olaylar
window.addEventListener("hashchange", route);
document.addEventListener("rc-theme", markThemeSeg);
$("themeBtn").addEventListener("click", () => window.RCTheme.toggle());
$("featTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ftab]");
    if (b) selectFeatureTab(b.dataset.ftab);
});
$("featTabs").addEventListener("keydown", (e) => {
    // Sekmeler arasında ok tuşlarıyla gezinme
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const tabs = [...document.querySelectorAll("#featTabs [data-ftab]")];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    next.focus();
    selectFeatureTab(next.dataset.ftab);
});
$("hideFeatures").addEventListener("click", () => { setFeatures(false); toast("Tanıtım gizlendi. Ayarlar veya Ctrl+K ile geri açabilirsiniz."); });
$("featToggle").addEventListener("change", (e) => setFeatures(e.target.checked));
$("logoutBtn").addEventListener("click", async () => {
    await fetch("/auth/logout", { method: "POST" });
    window.location.href = "/login";
});

$("mode").addEventListener("change", (e) => { $("maxPortField").hidden = e.target.value !== "range"; });
$("scanForm").addEventListener("submit", startScan);
$("recentTargets").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (chip) { $("target").value = chip.dataset.target; startScan(); }
});

$("feed").addEventListener("click", (e) => { const li = e.target.closest("li[data-id]"); if (li) openScan(li.dataset.id); });
$("targetBoard").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) openScan(tr.dataset.id); });
$("trendChart").addEventListener("click", (e) => { const pt = e.target.closest("circle.pt"); if (pt) openScan(pt.dataset.id); });

$("exportJson").addEventListener("click", () => currentReport && download(
    `reconclaw-${currentReport.target}-${currentReport.scan_id}.json`, JSON.stringify(currentReport, null, 2), "application/json"));
$("exportCsv").addEventListener("click", () => {
    if (!currentReport) return;
    if (!planAllows("exports")) return showUpgrade("CSV dışa aktarma Pro ve üzeri planlarda kullanılabilir.");
    window.location.href = `/api/scans/${currentReport.scan_id}/csv`;
});
$("exportPdf").addEventListener("click", () => {
    if (!currentReport) return;
    if (!planAllows("exports")) return showUpgrade("PDF rapor Pro ve üzeri planlarda kullanılabilir.");
    window.open(`/reports/${currentReport.scan_id}`, "_blank", "noopener");
});
$("showMap").addEventListener("click", () => go("map"));
$("rescan").addEventListener("click", () => { if (currentReport) { $("target").value = currentReport.target; go("scan"); } });
$("diffPrev").addEventListener("click", async () => {
    if (!currentReport) return;
    if (!planAllows("compare")) return showUpgrade("Tarama karşılaştırma Pro ve üzeri planlarda kullanılabilir.");
    await loadHistory();
    const prev = previousScanOf(currentReport);
    if (!prev) return toast("Bu hedefin daha eski bir taraması yok. Tekrar tarayıp karşılaştırabilirsiniz.", "err");
    location.hash = "compare";
    setTimeout(() => { fillCompareSelects(prev.id, currentReport.scan_id); runCompare(prev.id, currentReport.scan_id); }, 60);
});

let searchTimer;
$("historySearch").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadHistory, 250); });
$("history").addEventListener("change", (e) => { if (e.target.classList.contains("cmp")) updateCompareButton(); });
$("history").addEventListener("click", async (e) => {
    if (e.target.closest(".cmp")) return;
    const del = e.target.closest(".del");
    if (del) {
        if (!confirm(`#${del.dataset.id} numaralı tarama silinsin mi?`)) return;
        try {
            await api(`/api/scans/${del.dataset.id}`, { method: "DELETE" });
            if (currentReport?.scan_id === Number(del.dataset.id)) {
                currentReport = null;
                $("resultView").hidden = true;
                $("noResult").hidden = false;
            }
            toast("Tarama silindi.");
            loadHistory();
        } catch (err) { toast(err.message, "err"); }
        return;
    }
    const row = e.target.closest("tr.clickable");
    if (row) openScan(Number(row.dataset.id));
});
$("compareSelected").addEventListener("click", () => {
    const ids = [...document.querySelectorAll("#history .cmp:checked")].map((c) => Number(c.value)).sort((a, b) => a - b);
    location.hash = "compare";
    setTimeout(() => { fillCompareSelects(ids[0], ids[1]); runCompare(ids[0], ids[1]); }, 60);
});
$("compareForm").addEventListener("submit", (e) => { e.preventDefault(); runCompare($("cmpOld").value, $("cmpNew").value); });
$("mapSelect").addEventListener("change", (e) => drawMap(Number(e.target.value)));

$("accentSwatches").addEventListener("click", (e) => {
    const b = e.target.closest("[data-accent]");
    if (b) window.RCTheme.setAccent(b.dataset.accent);
});
$("sevFilter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sev]");
    if (b) { sevFilter = b.dataset.sev; renderFindings(); }
});
$("copyIp").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("fIp").textContent); toast("IP adresi kopyalandı."); }
    catch { toast("Kopyalanamadı (tarayıcı izni yok).", "err"); }
});
$("mapOut").addEventListener("click", (e) => {
    const node = e.target.closest(".node.port");
    const selected = node && node.classList.contains("sel");
    showMapDetail(node && !selected ? Number(node.dataset.port) : null);
});
$("mapOut").addEventListener("keydown", (e) => {
    const node = e.target.closest(".node.port");
    if (node && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showMapDetail(Number(node.dataset.port)); }
});
$("mapDetail").addEventListener("click", (e) => { if (e.target.id === "mapBack") showMapDetail(null); });
$("paletteBtn").addEventListener("click", () => openModal("paletteModal"));
$("paletteInput").addEventListener("input", () => { paletteSel = 0; renderPalette(); });
$("paletteInput").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); paletteSel = Math.min(paletteSel + 1, paletteItems.length - 1); renderPalette(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); paletteSel = Math.max(paletteSel - 1, 0); renderPalette(); }
    else if (e.key === "Enter") { e.preventDefault(); runPalette(paletteSel); }
});
$("paletteList").addEventListener("click", (e) => { const li = e.target.closest(".item"); if (li) runPalette(Number(li.dataset.i)); });
["paletteModal", "helpModal", "checkoutModal", "upgradeModal", "shareModal"].forEach((id) => $(id).addEventListener("click", (e) => { if (e.target.id === id) closeModals(); }));
$("bellBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    const pop = $("bellPop");
    pop.hidden = !pop.hidden;
    if (!pop.hidden) {
        try { localStorage.setItem("rc-bell-seen", $("bellBtn").dataset.newest || 0); } catch { /* yoksay */ }
        unseenEvents = 0;
        if (unseenAlerts) api("/api/alerts/seen", { method: "POST" }).then(() => { unseenAlerts = 0; updateBellCount(); }).catch(() => {});
        updateBellCount();
    }
});
$("bellList").addEventListener("click", (e) => { const li = e.target.closest("li[data-id]"); if (li) openScan(li.dataset.id); });
$("bellAlerts").addEventListener("click", (e) => { const li = e.target.closest("li[data-id]"); if (li) openScan(li.dataset.id); });
document.addEventListener("click", (e) => { if (!e.target.closest("#bellPop")) $("bellPop").hidden = true; });

$("periodSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-period]");
    if (!b) return;
    billingPeriod = b.dataset.period;
    document.querySelectorAll("#periodSeg button").forEach((x) => x.classList.toggle("on", x === b));
    if (planCatalog) renderPlanCards();
});
$("planGrid").addEventListener("click", (e) => {
    const b = e.target.closest("[data-plan]");
    if (b) openCheckout(b.dataset.plan);
});
$("checkoutConfirm").addEventListener("click", async () => {
    if (!pendingCheckout) return;
    $("checkoutConfirm").disabled = true;
    try {
        const body = { ...pendingCheckout, accept_terms: $("checkoutConsent").checked };
        if (!$("checkoutConsentRow").hidden && !body.accept_terms) {
            toast("Devam etmek için sözleşmeleri onaylayın.", "err");
            return;
        }
        const r = await api("/api/billing/checkout", { method: "POST", body });
        if (r.mode === "paytr") { showPaytr(r); return; }
        if (r.mode === "bank") { showBank(r); loadPlans(); return; }
        closeModals();
        toast(`${r.plan.name} planı etkinleşti${r.amount ? ` · ${money(r.amount, r.currency)}` : ""}${r.expires ? ` · ${r.expires.slice(0, 10)} tarihine kadar` : ""}.`);
        loadPlans();
    } catch (err) {
        toast(err.message, "err");
    } finally {
        $("checkoutConfirm").disabled = false;
    }
});
$("subSummary").addEventListener("click", async (e) => {
    if (e.target.id !== "cancelPlan") return;
    if (!confirm("Aboneliğiniz iptal edilip Free plana geçilecek. Emin misiniz?")) return;
    try {
        await api("/api/billing/cancel", { method: "POST" });
        toast("Abonelik iptal edildi, Free plana geçildi.");
        loadPlans();
    } catch (err) { toast(err.message, "err"); }
});
$("targetForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
        await api("/api/targets", { method: "POST", body: { host: $("targetHost").value } });
        $("targetHost").value = "";
        toast("Hedef eklendi. Doğrulama anahtarını DNS kaydına veya dosyaya ekleyin.");
        loadPlans();
    } catch (err) { toast(err.message, "err"); }
});
document.getElementById("emailDomainBox")?.addEventListener("click", async (e) => {
    if (e.target.id !== "emailDomainClaim") return;
    if (!$("emailDomainConfirm").checked) { toast("Devam etmek için yetkili olduğunuzu onaylayın.", "err"); return; }
    e.target.disabled = true;
    try {
        const r = await api("/api/targets/email-domain", { method: "POST", body: { confirm: true } });
        toast(`${r.host} doğrulanmış hedeflerinize eklendi (alt alan adları dahil).`);
        renderTargets(await api("/api/targets"));
    } catch (err) {
        toast(err.message, "err");
        e.target.disabled = false;
    }
});
document.getElementById("allowedTargets")?.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-testtarget]");
    if (!chip) return;
    go("scan");
    setTimeout(() => { const f = $("target"); if (f) { f.value = chip.dataset.testtarget; f.focus(); } }, 60);
});
$("batchScanBox").addEventListener("click", async (e) => {
    if (e.target.id !== "batchScanBtn") return;
    const targets = JSON.parse($("batchScanBox").dataset.hosts || "[]");
    e.target.disabled = true;
    $("batchResult").innerHTML = `<p class="muted small">${targets.length} hedef sırayla taranıyor...</p>`;
    try {
        const r = await api("/api/scan/batch", { method: "POST", body: { targets, plugins: true, udp: planAllows("plugins") } });
        $("batchResult").innerHTML = `<div class="table-wrap"><table><thead><tr><th>Hedef</th><th>Sonuç</th></tr></thead><tbody>
            ${r.results.map((x) => `<tr ${x.ok ? `class="clickable" data-batch-scan="${x.scan_id}"` : ""}><td><b>${esc(x.target)}</b></td>
            <td>${x.ok ? `Risk ${x.risk} · ${esc(x.level)} · ${x.open} açık TCP${x.udp ? ` · ${x.udp} UDP bulgusu` : ""}` : `<span class="badge sev-high">${esc(x.error)}</span>`}</td></tr>`).join("")}
            </tbody></table></div>`;
        toast(`${r.scanned} / ${r.results.length} hedef tarandı.`);
        loadHistory();
    } catch (err) { toast(err.message, "err"); $("batchResult").innerHTML = ""; }
    e.target.disabled = false;
});
$("batchScanBox").addEventListener("click", (e) => {
    const row = e.target.closest("[data-batch-scan]");
    if (row) openScan(row.dataset.batchScan);
});
$("targetList").addEventListener("click", async (e) => {
    const share = e.target.closest("[data-share]");
    if (share) {
        try {
            const on = share.dataset.shared !== "1";
            await api(`/api/targets/${share.dataset.share}/share`, { method: "POST", body: { share: on } });
            toast(on ? "Hedef şirketle paylaşıldı; tarama yetkili ekip üyeleri artık tarayabilir." : "Hedef şirket paylaşımından çıkarıldı.");
            renderTargets(await api("/api/targets"));
        } catch (err) { toast(err.message, "err"); }
        return;
    }
    const v = e.target.closest("[data-verify]");
    const d = e.target.closest("[data-untarget]");
    try {
        if (v) {
            v.disabled = true;
            v.textContent = "KONTROL EDİLİYOR...";
            const r = await api(`/api/targets/${v.dataset.verify}/verify`, { method: "POST" });
            toast(`${r.host} doğrulandı (${r.method === "dns" ? "DNS" : "dosya"}).`);
        } else if (d) {
            if (!confirm("Hedef listeden silinsin mi?")) return;
            await api(`/api/targets/${d.dataset.untarget}`, { method: "DELETE" });
        } else return;
        loadPlans();
    } catch (err) {
        toast(err.message, "err");
        if (v) { v.disabled = false; v.textContent = "DOĞRULA"; }
    }
});
document.querySelectorAll("#checkoutModal [data-close], #upgradeModal [data-close], #shareModal [data-close]").forEach((b) => b.addEventListener("click", closeModals));

document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        $("paletteModal").hidden ? openModal("paletteModal") : closeModals();
        return;
    }
    if (e.key === "Escape") { closeModals(); return; }
    if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    const views = Object.keys(VIEWS);
    if (/^[0-9]$/.test(e.key)) go(views[Number(e.key)]);
    else if (e.key === "n" || e.key === "N") go("scan");
    else if (e.key === "t" || e.key === "T") window.RCTheme.toggle();
    else if (e.key === "?") openModal("helpModal");
    else if (e.key === "/") { e.preventDefault(); go("history"); setTimeout(() => $("historySearch").focus(), 80); }
});

$("themeSeg").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-theme-pref]");
    if (b) window.RCTheme.set(b.dataset.themePref);
});
$("saveDefaults").addEventListener("click", () => {
    const d = {
        mode: $("defMode").value,
        max: Math.min(65535, Math.max(1, parseInt($("defMax").value, 10) || 1024)),
        timeout: Math.min(5, Math.max(0.2, parseFloat($("defTimeout").value) || 1)),
        plugins: $("defPlugins").checked,
    };
    try { localStorage.setItem(DEFAULTS_KEY, JSON.stringify(d)); } catch { /* yoksay */ }
    applyScanDefaults();
    toast("Tarama varsayılanları kaydedildi.");
});
$("profileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
        const u = await api("/api/me", { method: "PATCH", body: { name: $("pName").value } });
        $("userName").textContent = u.name;
        toast("Profil güncellendi.");
    } catch (err) { toast(err.message, "err"); }
});
$("passwordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
        await api("/api/me/password", { method: "POST", body: { current: $("curPw").value || null, new: $("newPw").value } });
        $("curPw").value = $("newPw").value = "";
        toast("Parola kaydedildi. Diğer cihazlardaki oturumlar kapatıldı.");
        loadSettings();
    } catch (err) { toast(err.message, "err"); }
});
$("revokeSessions").addEventListener("click", async () => {
    try {
        const r = await api("/api/me/sessions/revoke", { method: "POST" });
        toast(`${r.revoked} oturum kapatıldı.`);
        loadSettings();
    } catch (err) { toast(err.message, "err"); }
});
$("newToken").addEventListener("click", async () => {
    if (me?.has_api_token && !confirm("Mevcut anahtar geçersiz olacak. Yeni anahtar oluşturulsun mu?")) return;
    try {
        const { token } = await api("/api/me/token", { method: "POST" });
        $("tokenBox").hidden = false;
        $("tokenBox").textContent = `${token}\n\nBu anahtarı şimdi kopyalayın, tekrar gösterilmeyecek.`;
        curlExample(token);
        $("revokeToken").disabled = false;
        if (me) me.has_api_token = true;
    } catch (err) { toast(err.message, "err"); }
});
$("revokeToken").addEventListener("click", async () => {
    try {
        await api("/api/me/token", { method: "DELETE" });
        $("tokenBox").hidden = true;
        curlExample();
        $("revokeToken").disabled = true;
        if (me) me.has_api_token = false;
        toast("API anahtarı iptal edildi.");
    } catch (err) { toast(err.message, "err"); }
});
$("clearHistory").addEventListener("click", async () => {
    if (!confirm("TÜM tarama geçmişiniz kalıcı olarak silinecek. Emin misiniz?")) return;
    try {
        const r = await api("/api/scans", { method: "DELETE" });
        currentReport = null;
        $("resultView").hidden = true;
        $("noResult").hidden = false;
        toast(`${r.deleted} tarama silindi.`);
    } catch (err) { toast(err.message, "err"); }
});
$("deleteAccount").addEventListener("click", async () => {
    const email = prompt("Hesabınız ve tüm taramalarınız kalıcı olarak silinecek.\nOnaylamak için e-posta adresinizi yazın:");
    if (!email) return;
    try {
        await api("/api/me", { method: "DELETE", body: { confirm_email: email } });
        window.location.href = "/login";
    } catch (err) { toast(err.message, "err"); }
});

// ------------------------------------------------------------------ v10.0 iki adımlı doğrulama
function recoveryList(codes) {
    return `<div class="recovery-codes"><b>Kurtarma kodlarınız</b>
        <p class="muted small">Telefonunuzu kaybederseniz bu kodlarla giriş yaparsınız. Her kod <b>bir kez</b> kullanılır ve <b>yalnızca şimdi</b> gösterilir. Güvenli bir yere kaydedin.</p>
        <pre id="recoveryCodes">${codes.map(esc).join("\n")}</pre>
        <div class="actions"><button type="button" class="btn sm" data-2fa="copy">KOPYALA</button>
        <button type="button" class="btn sm" data-2fa="download">İNDİR (.txt)</button>
        <button type="button" class="btn sm primary" data-2fa="done">KAYDETTİM</button></div></div>`;
}

function renderTwoFactor(st) {
    const box = $("twoFactorBox");
    if (st.enabled) {
        box.innerHTML = `<div class="row-between"><span><span class="badge risk-low">AÇIK</span>
            <span class="muted small">Kalan kurtarma kodu: ${st.recovery_left}</span></span></div>
            <label class="field" style="margin-top:10px"><span>Uygulamadaki güncel kod (işlem onayı için)</span>
            <input type="text" id="twoFactorConfirm" inputmode="numeric" autocomplete="one-time-code" maxlength="20" placeholder="123456"></label>
            <div class="actions"><button type="button" class="btn sm" data-2fa="recovery">YENİ KURTARMA KODLARI</button>
            <button type="button" class="btn sm danger" data-2fa="disable">2FA'YI KAPAT</button></div>`;
    } else {
        box.innerHTML = `<div class="row-between"><span class="badge sev-medium">KAPALI</span>
            <button type="button" class="btn sm primary" data-2fa="setup">2FA'YI AÇ</button></div>`;
    }
}

async function loadTwoFactor() {
    try { renderTwoFactor(await api("/api/me/2fa")); } catch (err) { $("twoFactorBox").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

$("twoFactorBox").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-2fa]");
    if (!b) return;
    const action = b.dataset["2fa"];
    const code = () => ($("twoFactorConfirm")?.value || "").trim();
    try {
        if (action === "setup") {
            const s = await api("/api/me/2fa/setup", { method: "POST" });
            $("twoFactorBox").innerHTML = `<ol class="setup-steps">
                <li>Telefonunuza <b>Google Authenticator</b>, <b>Microsoft Authenticator</b> veya benzeri bir uygulama kurun.</li>
                <li>Uygulamada <b>QR kodu tarayın</b>${s.qr_svg ? "" : " (QR kodu üretilemedi; anahtarı elle girin)"}:</li></ol>
                ${s.qr_svg ? `<div class="qr-box">${s.qr_svg}</div>` : ""}
                <p class="muted small">QR okutamıyorsanız anahtarı elle girin: <code class="secret-key">${esc(s.secret.replace(/(.{4})/g, "$1 ").trim())}</code>
                · <a href="${esc(s.uri)}">uygulamada aç</a></p>
                <label class="field"><span>3. Uygulamada görünen 6 haneli kod</span>
                <input type="text" id="twoFactorConfirm" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456"></label>
                <div class="actions"><button type="button" class="btn sm" data-2fa="cancel">VAZGEÇ</button>
                <button type="button" class="btn sm primary" data-2fa="enable">ETKİNLEŞTİR</button></div>`;
            $("twoFactorConfirm").focus();
        } else if (action === "enable") {
            const r = await api("/api/me/2fa/enable", { method: "POST", body: { code: code() } });
            $("twoFactorBox").innerHTML = `<p><span class="badge risk-low">AÇIK</span> İki adımlı doğrulama etkin. Diğer cihazlardaki oturumlar kapatıldı.</p>` + recoveryList(r.recovery_codes);
            toast("İki adımlı doğrulama açıldı.");
        } else if (action === "recovery") {
            if (!confirm("Eski kurtarma kodlarınız geçersiz olacak ve yeni kodlar üretilecek. Devam edilsin mi?")) return;
            const r = await api("/api/me/2fa/recovery", { method: "POST", body: { code: code() } });
            $("twoFactorBox").innerHTML = recoveryList(r.recovery_codes);
        } else if (action === "disable") {
            if (!confirm("İki adımlı doğrulama kapatılsın mı? Hesabınız yalnızca parolayla korunacak.")) return;
            await api("/api/me/2fa/disable", { method: "POST", body: { code: code() } });
            toast("İki adımlı doğrulama kapatıldı.");
            loadTwoFactor();
        } else if (action === "copy") {
            await navigator.clipboard.writeText($("recoveryCodes").textContent);
            toast("Kurtarma kodları kopyalandı.");
        } else if (action === "download") {
            const blob = new Blob([`ReconClaw kurtarma kodları (${me?.email || ""})\n\n${$("recoveryCodes").textContent}\n`], { type: "text/plain" });
            const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "reconclaw-kurtarma-kodlari.txt" });
            a.click();
            URL.revokeObjectURL(a.href);
        } else if (action === "done" || action === "cancel") {
            loadTwoFactor();
            loadOrg();
        }
    } catch (err) { toast(err.message, "err"); }
});

// ------------------------------------------------------------------ v10.0 şirket çalışma alanı
const ORG_ROLE_BADGE = { owner: "owner-badge", security: "risk-low", auditor: "sev-info" };

function renderOrg(org) {
    const box = $("orgBox");
    if (!org) {
        box.innerHTML = `<form class="scan-form" id="orgCreateForm" autocomplete="off">
            <label class="field grow"><span>Şirket adı</span><input type="text" id="orgName" maxlength="80" placeholder="ör. Örnek Teknoloji A.Ş." required></label>
            <button type="submit" class="btn primary">ŞİRKET OLUŞTUR</button></form>
            <p class="muted small">Bir davet bağlantısı aldıysanız bağlantıyı açarak katılabilirsiniz.</p>`;
        return;
    }
    const owner = org.role === "owner";
    const members = org.members.map((m) => `<tr>
        <td><b>${esc(m.name || "—")}</b>${m.id === me?.id ? ' <span class="muted small">(siz)</span>' : ""}<br><span class="muted small">${esc(m.email)}</span></td>
        <td>${owner && m.role !== "owner" ? `<select data-org-role="${m.id}"><option value="security" ${m.role === "security" ? "selected" : ""}>Güvenlik sorumlusu</option><option value="auditor" ${m.role === "auditor" ? "selected" : ""}>Denetçi</option></select>`
            : `<span class="badge ${ORG_ROLE_BADGE[m.role]}">${esc(m.role_label.toLocaleUpperCase("tr-TR"))}</span>`}</td>
        <td>${m.totp_enabled ? '<span class="badge risk-low">2FA ✓</span>' : `<span class="badge ${org.require_2fa ? "sev-high" : "sev-medium"}">2FA YOK</span>`}</td>
        <td>${(owner && m.role !== "owner") ? `<button type="button" class="btn sm danger" data-org-remove="${m.id}">ÇIKAR</button>`
            : (!owner && m.id === me?.id) ? `<button type="button" class="btn sm danger" data-org-remove="${m.id}">AYRIL</button>` : ""}</td></tr>`).join("");
    const domains = org.domains.length
        ? org.domains.map((d) => `<span class="chip" title="Paylaşan: ${esc(d.shared_by)}">${esc(d.host)}${d.method !== "file" ? " · alt alan adları" : ""}</span>`).join(" ")
        : '<span class="muted small">Henüz paylaşılan alan adı yok. Abonelik → Doğrulanmış hedefler bölümünden "ŞİRKETLE PAYLAŞ" diyebilirsiniz.</span>';
    box.innerHTML = `
        <div class="row-between"><h4 style="margin:0;font-size:1.1rem">${esc(org.name)}</h4><span class="badge ${ORG_ROLE_BADGE[org.role]}">${esc(org.role_label.toLocaleUpperCase("tr-TR"))}</span></div>
        ${!org.can_scan && org.role !== "auditor" ? '<p class="lock-note">Şirket iki adımlı doğrulamayı zorunlu tutuyor: şirket alan adlarını taramak için 2FA\'yı açın.</p>' : ""}
        ${owner ? `<label class="toggle-row"><span>Tüm üyelere iki adımlı doğrulama zorunlu (2FA'sı olmayan üye şirket alan adlarını tarayamaz)</span>
            <input type="checkbox" id="orgRequire2fa" ${org.require_2fa ? "checked" : ""}></label>` : ""}
        <div class="table-wrap"><table><thead><tr><th>Üye</th><th>Rol</th><th>2FA</th><th></th></tr></thead><tbody>${members}</tbody></table></div>
        ${owner ? `<form class="scan-form" id="orgInviteForm" autocomplete="off" style="margin-top:12px">
            <label class="field grow"><span>Davet edilecek e-posta</span><input type="email" id="orgInviteEmail" placeholder="ad@sirketiniz.com" required></label>
            <label class="field"><span>Rol</span><select id="orgInviteRole"><option value="security">Güvenlik sorumlusu</option><option value="auditor">Denetçi (salt-okunur)</option></select></label>
            <button type="submit" class="btn primary">DAVET ET</button></form>
            <div id="orgInviteLink"></div>
            ${org.invites.length ? `<p class="muted small">Bekleyen davetler: ${org.invites.map((i) => `${esc(i.email)} <button type="button" class="btn sm" data-org-cancel="${i.id}">İPTAL</button>`).join(" · ")}</p>` : ""}` : ""}
        <p class="muted small" style="margin-bottom:4px">ŞİRKETLE PAYLAŞILAN ALAN ADLARI</p><div class="allowed-tags">${domains}</div>
        <p class="muted small" style="margin-bottom:4px">ORTAK TARAMALAR</p><div id="orgScans"><div class="empty">Yükleniyor...</div></div>
        ${owner ? '<div class="actions" style="justify-content:flex-end"><button type="button" class="btn sm danger" id="orgDissolve">ŞİRKETİ KAPAT</button></div>' : ""}`;
    loadOrgScans();
}

async function loadOrgScans() {
    try {
        const list = await api("/api/org/scans?limit=15");
        $("orgScans").innerHTML = list.length ? `<div class="table-wrap"><table><thead><tr><th>Tarih</th><th>Hedef</th><th>Risk</th><th>Tarayan</th></tr></thead><tbody>
            ${list.map((s) => `<tr class="clickable" data-org-scan="${s.id}"><td class="small">${esc(s.scan_time)}</td><td><b>${esc(s.target)}</b></td>
            <td>${s.risk_score} · ${esc(s.risk_level)}</td><td class="small">${esc(s.email)}</td></tr>`).join("")}</tbody></table></div>`
            : '<div class="empty">Şirket alan adlarında henüz tarama yok.</div>';
    } catch (err) { $("orgScans").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

async function loadOrg() {
    try { renderOrg((await api("/api/org")).org); } catch (err) { $("orgBox").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

$("orgBox").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
        if (e.target.id === "orgCreateForm") {
            renderOrg((await api("/api/org", { method: "POST", body: { name: $("orgName").value } })).org);
            toast("Şirket çalışma alanı oluşturuldu.");
        } else if (e.target.id === "orgInviteForm") {
            const r = await api("/api/org/invites", { method: "POST", body: { email: $("orgInviteEmail").value, role: $("orgInviteRole").value } });
            loadOrg().then(() => {
                $("orgInviteLink").innerHTML = `<p class="form-ok">${r.emailed ? "Davet e-postası gönderildi." : "Davet oluşturuldu."} Bağlantıyı kişiye iletebilirsiniz (7 gün geçerli):<br><code class="share-link">${esc(r.link)}</code></p>`;
            });
        }
    } catch (err) { toast(err.message, "err"); }
});

$("orgBox").addEventListener("change", async (e) => {
    try {
        if (e.target.id === "orgRequire2fa") {
            renderOrg((await api("/api/org", { method: "PATCH", body: { require_2fa: e.target.checked } })).org);
        } else if (e.target.dataset.orgRole) {
            renderOrg((await api(`/api/org/members/${e.target.dataset.orgRole}`, { method: "PATCH", body: { role: e.target.value } })).org);
            toast("Rol güncellendi.");
        }
    } catch (err) { toast(err.message, "err"); loadOrg(); }
});

$("orgBox").addEventListener("click", async (e) => {
    const rm = e.target.closest("[data-org-remove]");
    const cancel = e.target.closest("[data-org-cancel]");
    const scanRow = e.target.closest("[data-org-scan]");
    try {
        if (rm) {
            const self = Number(rm.dataset.orgRemove) === me?.id;
            if (!confirm(self ? "Şirketten ayrılmak istiyor musunuz? Paylaştığınız alan adları şirketten kaldırılır." : "Üye şirketten çıkarılsın mı?")) return;
            renderOrg((await api(`/api/org/members/${rm.dataset.orgRemove}`, { method: "DELETE" })).org);
        } else if (cancel) {
            renderOrg((await api(`/api/org/invites/${cancel.dataset.orgCancel}`, { method: "DELETE" })).org);
        } else if (e.target.id === "orgDissolve") {
            if (!confirm("Şirket çalışma alanı kapatılsın mı? Tüm üyelikler ve paylaşımlar kaldırılır; kişisel hedef ve taramalar kalır.")) return;
            await api("/api/org", { method: "DELETE" });
            renderOrg(null);
        } else if (scanRow) {
            openScan(scanRow.dataset.orgScan);
        }
    } catch (err) { toast(err.message, "err"); }
});

// ------------------------------------------------------------------ başlat
setFeatures(featuresVisible());
applyScanDefaults();
loadPlugins();
loadRecentTargets();
loadHistory();
loadSubscription();
loadAlerts();
route();
tick();
// PayTR dönüşü: /?odeme=basarili#plans (plan, imzalı bildirim gelince etkinleşir; birkaç saniye sürebilir)
(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("odeme");
    if (!result) return;
    history.replaceState(null, "", window.location.pathname + window.location.hash);
    if (result === "basarili") {
        toast("Ödemeniz alındı. Planınız onaylandıktan sonra birkaç saniye içinde etkinleşir.");
        setTimeout(loadSubscription, 4000);
        setTimeout(loadSubscription, 12000);
    } else {
        toast("Ödeme tamamlanamadı. Kartınızdan çekim yapılmadı; tekrar deneyebilirsiniz.", "err");
    }
})();
setInterval(() => { if (!document.hidden) loadAlerts(); }, 60000);
setInterval(tick, 1000);
// Genel bakış açıkken istatistikler ve olay akışı her 15 sn'de yenilenir
setInterval(() => { if (!document.hidden && !$("app").querySelector('[data-page="overview"]').hidden) loadStats(); }, 15000);
