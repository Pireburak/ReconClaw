"use strict";
// v10.0: şirket davetini kabul et
(() => {
    const btn = document.getElementById('acceptInvite');
    if (!btn) return;
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        const err = document.getElementById('formError');
        try {
            const res = await fetch('/api/org/accept', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({token: btn.dataset.token}),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Davet kabul edilemedi.');
            window.location.href = '/#settings';
        } catch (e) {
            err.textContent = e.message;
            err.hidden = false;
            btn.disabled = false;
        }
    });
})();
