/**
 * CASO 47 — Cloudflare Worker
 * 
 * Rutas:
 *   POST /chat/:witnessId     → Envía mensaje, recibe respuesta de texto
 *   POST /voice/:witnessId    → Genera audio con ElevenLabs para el último mensaje
 *   DELETE /reset/:witnessId  → Resetea la memoria del testigo
 *   GET  /status/:witnessId   → Devuelve estado actual (trust, mensajes, etc.)
 */

export { WitnessDurableObject } from './witness.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, route, witnessId] = url.pathname.split('/');

    // CORS — permite llamadas desde el frontend
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    if (!witnessId) {
      return json({ error: 'witnessId requerido' }, 400, corsHeaders);
    }

    // Obtiene (o crea) el Durable Object del testigo
    const doId = env.WITNESS_DO.idFromName(witnessId);
    const witnessStub = env.WITNESS_DO.get(doId);

    try {
      // Reenvía la request al Durable Object
      const doUrl = new URL(request.url);
      doUrl.pathname = `/${route}`;

      const doRequest = new Request(doUrl.toString(), {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });

      const doResponse = await witnessStub.fetch(doRequest, { env });
      const data = await doResponse.json();

      // Si hay texto que convertir a voz, llama a ElevenLabs
      if (route === 'chat' && data.text && env.ELEVENLABS_API_KEY) {
        const audioBase64 = await generateVoice(
          data.text,
          data.voiceId,
          data.emotion,
          env.ELEVENLABS_API_KEY
        );
        data.audioBase64 = audioBase64;
      }

      return json(data, doResponse.status, corsHeaders);

    } catch (err) {
      console.error('Worker error:', err);
      return json({ error: err.message }, 500, corsHeaders);
    }
  }
};

// ─── ElevenLabs TTS ────────────────────────────────────────────────────────

const EMOTION_VOICE_SETTINGS = {
  NERVIOSA:    { stability: 0.3, similarity_boost: 0.7, style: 0.6 },
  DEFENSIVA:   { stability: 0.4, similarity_boost: 0.8, style: 0.5 },
  EVASIVA:     { stability: 0.5, similarity_boost: 0.7, style: 0.3 },
  AGRESIVA:    { stability: 0.2, similarity_boost: 0.9, style: 0.8 },
  CONFUNDIDA:  { stability: 0.3, similarity_boost: 0.6, style: 0.4 },
  ASUSTADA:    { stability: 0.2, similarity_boost: 0.8, style: 0.7 },
  TRANQUILA:   { stability: 0.8, similarity_boost: 0.7, style: 0.2 },
  CÍNICA:      { stability: 0.6, similarity_boost: 0.8, style: 0.5 },
  DEFAULT:     { stability: 0.5, similarity_boost: 0.75, style: 0.4 },
};

async function generateVoice(text, voiceId, emotion, apiKey) {
  const settings = EMOTION_VOICE_SETTINGS[emotion?.toUpperCase()] 
    ?? EMOTION_VOICE_SETTINGS.DEFAULT;

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_multilingual_v2',  // Soporta español
        voice_settings: settings,
      }),
    }
  );

  if (!response.ok) {
    const err = await response.text();
    console.error('ElevenLabs error:', err);
    return null;  // Audio falla silenciosamente, el texto igual se devuelve
  }

  // Convierte el audio binario a base64 para enviarlo como JSON
  const audioBuffer = await response.arrayBuffer();
  return arrayBufferToBase64(audioBuffer);
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
