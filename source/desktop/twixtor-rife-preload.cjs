// TWIXTOR PRO · línea para desktop/preload.cjs
// =============================================
// Pegar esta línea dentro del objeto de contextBridge.exposeInMainWorld
// ('animeStudioDesktop'), junto a `aiTools` (preload.cjs, línea ~10):
//
//   twixtorRife: payload => ipcRenderer.invoke('as:twixtor-rife', payload),
//
// El módulo src/twixtorRife.ts la detecta automáticamente: si no está,
// reporta RIFE no disponible y el Twixtor Pro usa flujo óptico GPU.
