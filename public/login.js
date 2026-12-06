'use strict';
const $ = (id) => document.getElementById(id);
let setup = false;
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GMNC': '1' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}
$('toggle').onclick = () => {
  setup = !setup;
  $('tokenField').hidden = !setup;
  $('title').textContent = setup ? 'Create owner account' : 'Sign in';
  $('go').textContent = setup ? 'Create account' : 'Sign in';
  $('password').autocomplete = setup ? 'new-password' : 'current-password';
  $('toggle').textContent = setup ? 'Back to sign in' : 'First time? Create owner account';
};
$('f').onsubmit = async (e) => {
  e.preventDefault();
  $('msg').textContent = 'Working…';
  try {
    const b = { email: $('email').value, password: $('password').value };
    if (setup) { await post('/api/auth/setup', { ...b, setup_token: $('token').value }); }
    await post('/api/auth/login', b);
    location.href = '/';
  } catch (err) { $('msg').textContent = err.message; }
};
