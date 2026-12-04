"use strict";

const $ = (id) => document.getElementById(id);
let mode = "login";

function showError(message) {
    $("formError").textContent = message;
    $("formError").hidden = !message;
}

function setMode(next) {
    mode = next;
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === mode));
    const register = mode === "register";
    $("nameField").hidden = !register;
    $("strengthBox").hidden = !register;
    $("termsRow").hidden = !register;
    $("password").autocomplete = register ? "new-password" : "current-password";
    $("submitText").textContent = register ? "KAYDI OLUŞTUR" : "ERİŞİM İSTE";
    $("authTitle").textContent = register ? "Yeni operatör kaydı" : "Erişim terminali";
    $("authSub").textContent = register
        ? "Operatör dosyası açmak için bilgilerinizi girin."
        : "Devam etmek için kimlik bilgilerinizi girin.";
    showError("");
}

// Parola gücü: uzunluk + karakter çeşitliliği
function strength(pw) {
    let score = 0;
    if (pw.length >= 8) score++;
    if (pw.length >= 12) score++;
    if (/[a-zçğıöşü]/.test(pw) && /[A-ZÇĞİÖŞÜ]/.test(pw)) score++;
    if (/\d/.test(pw)) score++;
    if (/[^\w\sçğıöşüÇĞİÖŞÜ]/.test(pw)) score++;
    return score;
}

$("password").addEventListener("input", (e) => {
    if (mode !== "register") return;
    const s = strength(e.target.value);
    const levels = [
        ["0%", "var(--red)", "Çok zayıf"], ["20%", "var(--red)", "Zayıf"], ["40%", "var(--orange)", "Orta"],
        ["60%", "var(--yellow)", "İyi"], ["80%", "var(--green)", "Güçlü"], ["100%", "var(--green)", "Çok güçlü"],
    ];
    const [width, color, label] = levels[s];
    $("strengthBar").style.width = width;
    $("strengthBar").style.background = color;
    $("strengthText").textContent = `Parola gücü: ${label}`;
});

$("pwToggle").addEventListener("click", () => {
    const input = $("password");
    input.type = input.type === "password" ? "text" : "password";
    $("pwToggle").classList.toggle("on", input.type === "text");
});

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.tab)));
$("themeBtn").addEventListener("click", () => window.RCTheme.toggle());

$("authForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = $("email").value.trim();
    const password = $("password").value;
    if (!email || !password) return showError("E-posta ve parola gerekli.");
    if (mode === "register" && password.length < 8) return showError("Parola en az 8 karakter olmalı.");

    const body = { email, password, remember: $("remember").checked, website: $("website").value };
    // Cloudflare Turnstile açıksa jetonunu ekle
    const ts = document.querySelector('[name="cf-turnstile-response"]');
    if (ts) {
        if (!ts.value) return showError("Lütfen robot olmadığınızı doğrulayın.");
        body.captcha = ts.value;
    }
    if (mode === "register") {
        if (!$("acceptTerms").checked) return showError("Kayıt için Kullanım Şartları'nı kabul etmeniz gerekiyor.");
        body.name = $("name").value.trim();
        body.accept_terms = true;
    }

    const btn = $("submitBtn");
    btn.disabled = true;
    try {
        const res = await fetch(mode === "register" ? "/auth/register" : "/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (data.verification_required) {
            window.location.href = '/eposta-dogrula';
            return;
        }
        if (data.two_factor_required) {
            window.location.href = '/iki-adim';
            return;
        }
        if (!res.ok) {
            const detail = Array.isArray(data.detail) ? data.detail.map((d) => d.msg).join(", ") : data.detail;
            throw new Error(detail || `HTTP ${res.status}`);
        }
        window.location.href = "/";
    } catch (err) {
        showError(err.message);
        btn.disabled = false;
        if (window.turnstile) window.turnstile.reset();  // jeton tek kullanımlık
    }
});

// Başlıkta daktilo efekti
(function typeTitle() {
    const el = $("typed");
    const text = el.dataset.text;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let i = 0;
    el.textContent = "";
    const step = () => {
        el.textContent = text.slice(0, ++i);
        if (i < text.length) setTimeout(step, 55);
    };
    setTimeout(step, 300);
})();

// Yetenek özeti sekmeleri
$("capTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-ftab]");
    if (!b) return;
    document.querySelectorAll("#capTabs [data-ftab]").forEach((t) => {
        t.classList.toggle("on", t === b);
        t.setAttribute("aria-selected", t === b);
    });
    document.querySelectorAll(".cap-list").forEach((l) => { l.hidden = l.dataset.fpanel !== b.dataset.ftab; });
});

// OAuth hatası sonrası adres çubuğundaki ?error= parametresini temizle
if (window.location.search) history.replaceState(null, "", "/login");
