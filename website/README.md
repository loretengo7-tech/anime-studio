# animestudio.online — página oficial (Netlify)

- `site/` — lo que se sube a Netlify (es el zip). La home es el build de Vite original
  (Three.js, `assets/index-*.js/css`); no está su código fuente acá.
- `account/` — código de **/cuenta/** (login, registro, recuperar contraseña, "Mi cuenta" y
  descarga), del **panel /admin/** (`account/src/admin/`), de las **páginas legales**
  (`account/src/legal/`) y de la CSS extra de la home (`account/src/home/`).
  `npm install && npm run build` genera todo dentro de `site/`.
- `animestudio-netlify.zip` — `site/` comprimido, listo para arrastrar a Netlify.

## Qué se agregó a la home

1. Botón **Cuenta** en el header, al lado de Contacto (dice **Mi cuenta** si hay sesión).
2. Un script chico en el `<head>`: si un link de email de la cuenta (confirmar / recuperar
   contraseña, también los que manda la app de PC) cae en la home, lo pasa a `/cuenta/`.
3. Para Paddle (dic 2026): la sección "Web Dev" pasó a ser **Planes** (`#planes`: precios
   Básico/Full y tabla), el contacto muestra el email y los links legales, el FAQ dice
   precios/reembolsos/Paddle y el footer linkea Términos, Privacidad y Reembolsos. Se sacó la
   oferta de páginas web por encargo (Paddle no acepta servicios a medida) y se aclaró que la
   app es solo para PC con Windows.
   - El JS de la home (build de Vite, sin fuente) usa elementos de la vieja sección
     (`#term`, `#hex`, `#build`, `#score`, `#spark`, `#fps`, `#hireForm`, `#curtain`…):
     siguen en el HTML pero ocultos. Si se borran, el JS falla y se cae la escena 3D.
   - En ese JS se cambiaron solo textos ("iPhone y Android" → "PC con Windows", "Interfaz AE" →
     "Interfaz PRO", "Deep Glow" → "Ultra Glow") y por eso se renombró a
     `assets/index-72bbab2b.js` (cada nombre queda en caché 1 año: renombrar si se vuelve a tocar).
   - Marcas: el eslogan es "Motion graphics para anime"; After Effects se nombra solo para
     describir compatibilidad ("estilo After Effects") y el footer y los Términos aclaran que
     AnimeStudio no está afiliado a Adobe.
   - Los estilos nuevos están en `account/src/home/home.css`; el build los publica como
     `assets/home-<hash>.css` y actualiza el `<link>` de `index.html`.

## Páginas legales

`/terminos/`, `/privacidad/` y `/reembolsos/` (castellano + versión en inglés, `#en`). Fuente en
`account/src/legal/` (una plantilla + el texto de cada página), sin JS, con CSP estricta.
Vendedor: Luis Caballero (Asunción, Paraguay) — tiene que coincidir con el nombre de la cuenta
de Paddle. Paddle figura como Merchant of Record; reembolso completo dentro de 30 días de cada pago.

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

- `_headers`: CSP estricta en `/cuenta/*` y `/admin/*` (solo scripts propios; conexiones solo a Supabase y a
  la API de GitHub), sin iframes (`frame-ancestors 'none'`), `no-referrer`, `nosniff`.
- El build falla si aparece una clave secreta (`sb_secret_…`, JWT que no sea `anon`, `sk-ant-…`).
- Los datos del usuario se muestran con `textContent` (nombre con HTML no se ejecuta).

## Pruebas

```bash
cd website/account
node test/serve.mjs ../site 8787 &      # servidor que aplica _headers como Netlify
node test/site-e2e.cjs shots-site
TEST_EMAIL=… TEST_PASSWORD=… node test/e2e.cjs shots
NODE_USE_ENV_PROXY=1 TEST_EMAIL=… TEST_PASSWORD=… node test/rls-probe.mjs
```

`site-e2e.cjs` revisa la home (planes, contacto, footer, que el JS siga andando, celular) y las
páginas legales (CSP, textos de Paddle, inglés, links). `e2e.cjs` usa el Supabase real (login, sesión, cambio de contraseña, link de recuperación) y
simula registro / recuperar / roles / Google para no mandar emails. `rls-probe.mjs` verifica
que un usuario común solo lea lo suyo y no pueda darse plan ni rol.

## Panel /admin/ (solo owner y admin)

La seguridad está en el servidor; la página solo muestra lo que el servidor deja.

- Todo pasa por la Edge Function `admin` (`source/supabase/functions/admin`). En **cada** pedido:
  valida el token, y la función SQL `admin_gate` revisa el rol en `profiles` (con vencimiento),
  que no esté baneado, **2FA (aal2)**, que la sesión exista, y la **inactividad**: más de
  15 min sin pedidos o más de 8 h → borra la sesión en Supabase (el token deja de servir).
- Las tablas nuevas tienen RLS y sin permisos para `anon`/`authenticated`; solo se tocan con
  funciones `security definer` que llama la Edge Function. Cada acción (y cada intento
  denegado) queda en `admin_audit_log` en la misma transacción; esa tabla no se puede editar
  ni borrar (triggers).
- Nadie cambia su propio rol (trigger `protect_profile_rank`); solo el owner asigna admin/beta.
  Solo el owner: roles, reembolsos, precios y cuotas del rango admin.
- Admin: da/quita planes gratis (hasta 90 días), banea usuarios sin rol, cuotas por usuario y
  de Básico/Full/Beta, descuentos por evento, estado de bugs.
- 2FA: la primera vez pide escanear un QR (app de autenticación). Si el owner pierde el
  celular, desde el SQL editor de Supabase:
  `delete from auth.mfa_factors where user_id = '<id del owner>';` y vuelve a activarlo.
- Opcional (secrets de la función `admin`): `ADMIN_ORIGINS` (orígenes extra permitidos,
  separados por coma) y `GITHUB_TOKEN` (para leer las descargas sin límite de GitHub).
- Paddle todavía no está conectado: reembolsos y cancelar suscripción responden "Paddle no
  conectado"; los planes gratis (`plan_grants`) ya funcionan y la app los ve por `ai`.

```bash
cd website/account
node test/serve.mjs ../site 8787 &
# cuentas de prueba: owner sin 2FA, admin, usuario común (ver test/admin-api.mjs)
USERS=users.json STATE=state.json NODE_USE_ENV_PROXY=1 node test/admin-api.mjs 1   # servidor (fases 2 y 3: ver el archivo)
USERS=users.json STATE=state.json NODE_USE_ENV_PROXY=1 node test/admin-e2e.cjs shots-admin
```
