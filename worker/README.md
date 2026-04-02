# CASO 47 — Backend Setup

## Estructura de archivos

```
worker/
├── src/
│   ├── index.js      ← Worker principal (routing + ElevenLabs)
│   └── witness.js    ← Durable Object (memoria + Claude)
├── wrangler.toml     ← Configuración de Cloudflare
└── README.md
```

## 1. Instalar Wrangler

```bash
npm install -g wrangler
wrangler login
```

## 2. Cargar los secrets (nunca en código)

```bash
wrangler secret put ANTHROPIC_API_KEY
# → pega tu key de Anthropic

wrangler secret put ELEVENLABS_API_KEY
# → pega tu key de ElevenLabs
```

## 3. Desarrollo local

```bash
wrangler dev
# Worker corre en http://localhost:8787
```

> Los Durable Objects en local usan almacenamiento en memoria,
> no persisten entre reinicios del servidor de desarrollo.

## 4. Deploy a producción

```bash
wrangler deploy
# Te da una URL tipo: https://caso-47-worker.<tu-cuenta>.workers.dev
```

---

## API Reference

### POST `/chat/:witnessId`
Envía un mensaje al testigo y recibe respuesta de texto + audio.

**witnessId válidos:** `elena`, `marcos`, `diana`, `rex`

**Body:**
```json
{
  "witnessId": "elena",
  "message": "¿Qué viste en el pasillo esa noche?"
}
```

**Response:**
```json
{
  "text": "En lo que respecta al hotel, no es mi costumbre...",
  "emotion": "NERVIOSA",
  "clue": "Vio una discusión en el pasillo del cuarto piso",
  "trust": 38,
  "voiceId": "EXAVITQu4vr4xnSDxMaL",
  "witnessName": "Elena Russo",
  "messageCount": 3,
  "audioBase64": "//uQxAAA..." // mp3 en base64, null si ElevenLabs falla
}
```

### GET `/status/:witnessId`
Estado actual del testigo (sin llamar a Claude ni ElevenLabs).

```json
{
  "messageCount": 5,
  "trust": 52,
  "lastMessage": { "role": "assistant", "content": "...", "timestamp": 1234567890 }
}
```

### DELETE `/reset/:witnessId`
Borra la memoria del testigo (historial + confianza).

---

## Conectar el frontend

En el HTML, reemplaza la función `callClaude()` con:

```javascript
const WORKER_URL = 'https://caso-47-worker.<tu-cuenta>.workers.dev';

async function callWorker(witnessId, message) {
  const res = await fetch(`${WORKER_URL}/chat/${witnessId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ witnessId, message }),
  });
  return res.json();
}

// Para reproducir el audio:
function playAudioBase64(base64) {
  const audio = new Audio(`data:audio/mp3;base64,${base64}`);
  audio.play();
}
```

---

## Cómo funcionan los Durable Objects aquí

Cada testigo (`elena`, `marcos`, `diana`, `rex`) tiene **su propio DO**:

```
/chat/elena  → DO id: "elena"  → instancia única con su historial
/chat/marcos → DO id: "marcos" → instancia única con su historial
```

Cloudflare garantiza que siempre es **la misma instancia** la que responde,
sin importar desde qué parte del mundo llegue la request. La memoria
persiste entre sesiones — si el jugador vuelve al día siguiente,
el testigo recuerda todo lo que le dijo.

## Cómo funciona la voz adaptativa (ElevenLabs)

La emoción detectada en la respuesta de Claude (`NERVIOSA`, `AGRESIVA`, etc.)
mapea a diferentes parámetros de voz de ElevenLabs:

| Emoción    | stability | similarity | style |
|------------|-----------|------------|-------|
| AGRESIVA   | 0.2       | 0.9        | 0.8   |
| NERVIOSA   | 0.3       | 0.7        | 0.6   |
| TRANQUILA  | 0.8       | 0.7        | 0.2   |
| EVASIVA    | 0.5       | 0.7        | 0.3   |

Esto hace que la voz del testigo cambie emocionalmente en tiempo real
según cómo evoluciona el interrogatorio.
