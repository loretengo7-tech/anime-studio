# animestudio.online — página oficial (Netlify)

- `site/` — lo que se sube a Netlify (es el zip). La home es el build de Vite original
  (Three.js, `assets/index-*.js/css`); no está su código fuente acá.
- `account/` — código de la página **/cuenta/** (login, registro, recuperar contraseña,
  panel "Mi cuenta" y descarga). `npm install && npm run build` la genera en `site/cuenta/`.
- `animestudio-netlify.zip` — `site/` comprimido, listo para arrastrar a Netlify.

## Qué se agregó a la home (lo único que cambió del diseño)

1. Botón **Cuenta** en el header, al lado de Contacto (dice **Mi cuenta** si hay sesión).
2. Un script chico en el `<head>`: si un link de email de la cuenta (confirmar / recuperar
   contraseña, también los que manda la app de PC) cae en la home, lo pasa a `/cuenta/`.

## Cuentas (Supabase Auth)

- Mismo proyecto y mismas cuentas que la app de PC (`wiowdniuhuilukmflvhp`), flujo implicit
  como la app, así los links de recuperación pedidos desde la app también funcionan acá.
- En el frontend solo está la clave **publishable** (pública por diseño). El plan y el rol se
  leen con la función `ai` (`action: status`, la misma fuente que usa la app) y, si no responde,
  directo de `profiles`/`subscriptions` (RLS: cada uno solo lee lo suyo).
- "Cerrar sesión" cierra solo en el navegador (`scope: local`), no saca de la app de PC.
- **Google**: el botón aparece solo cuando Google está activado en Supabase
  (Authentication → Sign In / Providers → Google, con el Client ID/Secret de Google Cloud y la
  redirect `https://wiowdniuhuilukmflvhp.supabase.co/auth/v1/callback`).
- **URLs de Auth** (Authentication → URL Configuration): Site URL `https://animestudio.online`
  y en Redirect URLs `https://animestudio.online/cuenta/`.

## Seguridad

- `_headers`: CSP estricta en `/cuenta/*` (solo scripts propios; conexiones solo a Supabase y a
  la API de GitHub), sin iframes (`frame-ancestors 'none'`), `no-referrer`, `nosniff`.
- El build falla si aparece una clave secreta (`sb_secret_…`, JWT que no sea `anon`, `sk-ant-…`).
- Los datos del usuario se muestran con `textContent` (nombre con HTML no se ejecuta).

## Pruebas

```bash
cd website/account
node test/serve.mjs ../site 8787 &      # servidor que aplica _headers como Netlify
TEST_EMAIL=… TEST_PASSWORD=… node test/e2e.cjs shots
NODE_USE_ENV_PROXY=1 TEST_EMAIL=… TEST_PASSWORD=… node test/rls-probe.mjs
```

`e2e.cjs` usa el Supabase real (login, sesión, cambio de contraseña, link de recuperación) y
simula registro / recuperar / roles / Google para no mandar emails. `rls-probe.mjs` verifica
que un usuario común solo lea lo suyo y no pueda darse plan ni rol.
