"use strict";
// v10.0: girişte iki adımlı doğrulama kodu (uygulama kodu veya tek kullanımlık kurtarma kodu)
(() => {
    const $ = id => document.getElementById(id);
    $('themeBtn')?.addEventListener('click', () => window.RCTheme.toggle());
    let recovery = false;
    const error = message => {
        $('formError').textContent = message;
        $('formError').hidden = !message;
    };
    $('useRecovery').addEventListener('click', () => {
        recovery = !recovery;
        $('twoFactorCode').value = '';
        $('twoFactorCode').inputMode = recovery ? 'text' : 'numeric';
        $('twoFactorLabel').textContent = recovery ? 'Kurtarma kodu (ör. A1B2-C3D4-E5F6)' : '6 haneli uygulama kodu';
        $('useRecovery').textContent = recovery ? 'UYGULAMA KODUNA DÖN' : 'TELEFONUMA ERİŞEMİYORUM · KURTARMA KODU';
        $('twoFactorCode').focus();
    });
    $('twoFactorForm').addEventListener('submit', async event => {
        event.preventDefault();
        const code = $('twoFactorCode').value.trim();
        if (!recovery && !/^[0-9]{6}$/.test(code.replace(/\s/g, ''))) return error('6 haneli kodu girin.');
        if (recovery && code.length < 10) return error('Kurtarma kodunu eksiksiz girin.');
        error('');
        $('twoFactorButton').disabled = true;
        try {
            const res = await fetch('/auth/2fa', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code}),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Kod doğrulanamadı.');
            window.location.href = data.recovery_used ? '/#settings' : '/';
        } catch (err) {
            error(err.message);
            $('twoFactorButton').disabled = false;
            if (/süresi doldu|Yeniden giriş/.test(err.message)) setTimeout(() => { window.location.href = '/login'; }, 2500);
        }
    });
})();
